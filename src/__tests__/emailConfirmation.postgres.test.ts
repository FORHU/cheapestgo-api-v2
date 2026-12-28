/**
 * Email confirmation against a real PostgreSQL: a sign-up makes no account until its code is
 * entered from the browser that started it, wrong codes run out, resends are limited, an existing
 * account confirms its address, and a Google sign-in to an unconfirmed account ends the password
 * and sessions somebody may have set without owning the address.
 *
 * Runs in CI against the staff-auth test database, with the email_confirmation migration applied.
 * Each test runs in a transaction that is rolled back.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

const state = vi.hoisted(() => ({
    tx: null as Prisma.TransactionClient | null,
    store: new Map<string, string>(),
    sent: [] as { to: string; code: string }[],
}));

vi.mock('@/lib/prisma', () => ({
    get prisma() {
        return new Proxy(state.tx!, {
            get(target, key) {
                if (key === '$transaction') return (fn: (tx: unknown) => unknown) => fn(target);
                return Reflect.get(target, key);
            },
        });
    },
}));

vi.mock('@/config', () => ({
    config: { NODE_ENV: 'test', JWT_SECRET: 'test-session-secret', JWT_REFRESH_EXPIRES_IN: '7d' },
}));

vi.mock('@/lib/redis', () => ({
    redis: {
        set: async (k: string, v: string) => { state.store.set(k, v); return 'OK'; },
        get: async (k: string) => state.store.get(k) ?? null,
    },
}));

// The codes that would have been emailed, read back by the tests as the inbox would.
vi.mock('@/lib/auth/emailCodes', async importOriginal => {
    const real = await importOriginal<typeof import('@/lib/auth/emailCodes')>();
    return {
        ...real,
        canDeliverCodes: () => true,
        deliverCode: async (to: string, code: string) => { state.sent.push({ to, code }); return true; },
    };
});

const PASSWORD = 'Correct-Horse-42';
const lastCode = () => state.sent.at(-1)!.code;
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('email confirmation in PostgreSQL', () => {
    const db = new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL });
    afterAll(() => db.$disconnect());
    beforeEach(() => { state.sent = []; state.store.clear(); });

    async function inRollback(work: (tx: Prisma.TransactionClient) => Promise<void>) {
        const rollback = new Error('discard fixtures');
        await expect(db.$transaction(async tx => {
            state.tx = tx;
            await work(tx);
            throw rollback;
        }, { timeout: 30_000 })).rejects.toBe(rollback);
    }

    const service = () => import('@/services/emailConfirmation.service');
    const address = () => `signup-${randomUUID()}@example.test`;
    const verified = async (tx: Prisma.TransactionClient, id: string) =>
        (await tx.$queryRaw<{ v: boolean }[]>`SELECT email_verified_at IS NOT NULL AS v FROM users WHERE id = ${id}::uuid`)[0].v;

    it('makes no account until the code comes back with the token, then makes it confirmed', async () => {
        const s = await service();
        await inRollback(async tx => {
            const email = address();
            const started = await s.startSignup({ email, password: PASSWORD, first_name: 'Ji' });
            expect(state.sent).toEqual([{ to: email, code: expect.stringMatching(/^\d{6}$/) }]);
            expect(await tx.users.findUnique({ where: { email } })).toBeNull();

            const user = await s.confirmSignup(started.pendingToken, lastCode());
            expect(user).toMatchObject({ email, first_name: 'Ji', role: 'user' });
            expect(await verified(tx, user.id)).toBe(true);
            // The code worked once: the pending sign-up is gone.
            await expect(s.confirmSignup(started.pendingToken, lastCode())).rejects.toMatchObject({ code: 'SIGNUP_EXPIRED' });
        });
    });

    it('refuses an address that has an account, as sign-up did before', async () => {
        const s = await service();
        await inRollback(async tx => {
            const email = address();
            await tx.users.create({ data: { email, role: 'user' } });
            await expect(s.startSignup({ email, password: PASSWORD })).rejects.toMatchObject({ code: 'EMAIL_TAKEN' });
            expect(state.sent).toEqual([]);
        });
    });

    it('lets anyone start a sign-up for an address, but only the browser that started one finishes it', async () => {
        const s = await service();
        await inRollback(async tx => {
            const email = address();
            const someoneElse = await s.startSignup({ email, password: 'Attacker-Pass-1' });
            const owner = await s.startSignup({ email, password: PASSWORD });
            const ownersCode = lastCode();

            // The owner's code is no good with the other sign-up's token.
            await expect(s.confirmSignup(someoneElse.pendingToken, ownersCode)).rejects.toMatchObject({ code: 'CODE_INVALID' });

            const user = await s.confirmSignup(owner.pendingToken, ownersCode);
            const row = await tx.users.findUniqueOrThrow({ where: { id: user.id } });
            const bcrypt = await import('bcryptjs');
            expect(await bcrypt.compare(PASSWORD, row.password_hash!)).toBe(true);
            // Every other sign-up for the address ends with it.
            await expect(s.confirmSignup(someoneElse.pendingToken, ownersCode)).rejects.toMatchObject({ code: 'SIGNUP_EXPIRED' });
        });
    });

    it('stops taking codes after five wrong ones, until a new code is sent', async () => {
        const s = await service();
        await inRollback(async tx => {
            const started = await s.startSignup({ email: address(), password: PASSWORD });
            const code = lastCode();
            for (let left = 4; left >= 0; left--) {
                await expect(s.confirmSignup(started.pendingToken, wrong(code)))
                    .rejects.toMatchObject({ code: 'CODE_INVALID', details: { attemptsLeft: left } });
            }
            await expect(s.confirmSignup(started.pendingToken, code)).rejects.toMatchObject({ code: 'CODE_LOCKED' });

            // A resend is a fresh code with fresh tries, once the minute has passed.
            await expect(s.resendSignup(started.pendingToken)).rejects.toMatchObject({ code: 'RESEND_TOO_SOON' });
            await tx.$executeRaw`UPDATE email_codes SET last_sent_at = now() - interval '2 minutes'`;
            await s.resendSignup(started.pendingToken);
            expect(lastCode()).not.toBe(code);
            await expect(s.confirmSignup(started.pendingToken, lastCode())).resolves.toMatchObject({ role: 'user' });
        });
    });

    it('refuses an expired code', async () => {
        const s = await service();
        await inRollback(async tx => {
            const started = await s.startSignup({ email: address(), password: PASSWORD });
            await tx.$executeRaw`UPDATE email_codes SET code_expires_at = now() - interval '1 second'`;
            await expect(s.confirmSignup(started.pendingToken, lastCode())).rejects.toMatchObject({ code: 'CODE_EXPIRED' });
        });
    });

    it('limits how many codes one address is sent in an hour', async () => {
        const s = await service();
        const { MAX_CODES_PER_ADDRESS_PER_HOUR } = await import('@/lib/auth/emailCodes');
        await inRollback(async () => {
            const email = address();
            for (let i = 0; i < MAX_CODES_PER_ADDRESS_PER_HOUR; i++) await s.startSignup({ email, password: PASSWORD });
            await expect(s.startSignup({ email, password: PASSWORD })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
            expect(state.sent).toHaveLength(MAX_CODES_PER_ADDRESS_PER_HOUR);
        });
    });

    it('confirms an existing account with a code sent to its own address', async () => {
        const s = await service();
        await inRollback(async tx => {
            const email = address();
            const user = await tx.users.create({ data: { email, role: 'user', password_hash: 'x' } });
            expect(await verified(tx, user.id)).toBe(false);

            await s.startConfirmation(user.id, 'ko');
            expect(state.sent).toEqual([{ to: email, code: expect.any(String) }]);
            await expect(s.confirmAddress(user.id, wrong(lastCode()))).rejects.toMatchObject({ code: 'CODE_INVALID' });
            await s.confirmAddress(user.id, lastCode());
            expect(await verified(tx, user.id)).toBe(true);
            await expect(s.startConfirmation(user.id)).resolves.toEqual({ alreadyConfirmed: true });
        });
    });

    it('ends a password set without proof when Google proves the address, and keeps the account', async () => {
        const s = await service();
        await inRollback(async tx => {
            const user = await tx.users.create({ data: { email: address(), role: 'user', password_hash: 'set-by-someone' } });
            await tx.$executeRaw`
                INSERT INTO identity_links (user_id, provider, external_subject, verified_at, created_user)
                VALUES (${user.id}::uuid, 'https://shopro.example', ${randomUUID()}, now(), false)`;

            await expect(s.secureGoogleSignIn(user, true)).resolves.toEqual({ passwordCleared: true });

            const after = await tx.users.findUniqueOrThrow({ where: { id: user.id } });
            expect(after.password_hash).toBeNull();
            expect(await verified(tx, user.id)).toBe(true);
            const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM identity_links WHERE user_id = ${user.id}::uuid`;
            expect(n).toBe(0);
            // Every session opened before now is refused.
            expect(state.store.get(`session:revoked-before:${user.id}`)).toEqual(expect.any(String));
        });
    });

    it('leaves a confirmed account alone, and refuses an unverified Google address on a password account', async () => {
        const s = await service();
        await inRollback(async tx => {
            const confirmed = await tx.users.create({ data: { email: address(), role: 'user', password_hash: 'theirs' } });
            await s.markEmailVerified(confirmed.id);
            await expect(s.secureGoogleSignIn(confirmed, true)).resolves.toEqual({ passwordCleared: false });
            expect((await tx.users.findUniqueOrThrow({ where: { id: confirmed.id } })).password_hash).toBe('theirs');

            const unconfirmed = await tx.users.create({ data: { email: address(), role: 'user', password_hash: 'unknown' } });
            await expect(s.secureGoogleSignIn(unconfirmed, false)).rejects.toMatchObject({ code: 'EMAIL_UNVERIFIED' });
            expect(state.store.size).toBe(0);
        });
    });
});
