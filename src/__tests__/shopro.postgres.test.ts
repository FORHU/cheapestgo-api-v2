/**
 * The account changes SHOPRO sign-in makes, against a real PostgreSQL: linking, the one-link
 * rules the unique indexes enforce, and what a withdrawal clears and what it keeps.
 *
 * Runs in CI against the staff-auth test database, which has the `identity_links` and
 * `partner_identity_events` tables from the oauth_provider and shopro_sign_in migrations. Each
 * test runs in a transaction that is rolled back.
 */

import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

const state = vi.hoisted(() => ({ tx: null as Prisma.TransactionClient | null, store: new Map<string, string>() }));

vi.mock('@/lib/prisma', () => ({
    get prisma() {
        // A transaction client has no `$transaction` of its own; nested work joins the outer one.
        return new Proxy(state.tx!, {
            get(target, key) {
                if (key === '$transaction') return (fn: (tx: unknown) => unknown) => fn(target);
                return Reflect.get(target, key);
            },
        });
    },
}));

vi.mock('@/config', () => ({
    config: {
        NODE_ENV: 'test',
        JWT_SECRET: 'test-session-secret',
        JWT_REFRESH_EXPIRES_IN: '7d',
        SITE_URL: 'https://airanggo.com',
        SHOPRO_ISSUER: 'https://auth.example.test/realms/shopro',
        SHOPRO_CLIENT_ID: 'airanggo-web',
        SHOPRO_CLIENT_SECRET: 'secret',
        SHOPRO_REDIRECT_URI: 'https://airanggo.com/api/v2/auth/shopro/callback',
    },
}));

vi.mock('@/lib/redis', () => ({
    redis: {
        set: async (k: string, v: string) => { state.store.set(k, v); return 'OK'; },
        get: async (k: string) => state.store.get(k) ?? null,
        del: async (k: string) => (state.store.delete(k) ? 1 : 0),
    },
}));

const ISSUER = 'https://auth.example.test/realms/shopro';
const identity = (subject: string) => ({ issuer: ISSUER, subject, expires: Math.floor(Date.now() / 1000) + 300 });

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('SHOPRO accounts in PostgreSQL', () => {
    const db = new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL });
    afterAll(() => db.$disconnect());

    async function inRollback(work: (tx: Prisma.TransactionClient) => Promise<void>) {
        const rollback = new Error('discard SHOPRO fixtures');
        await expect(db.$transaction(async tx => {
            state.tx = tx;
            await work(tx);
            throw rollback;
        }, { timeout: 20_000 })).rejects.toBe(rollback);
    }

    it('links by (issuer, subject), signs the linked account straight back in, and refuses a second link', async () => {
        process.env.BRAND_NAME = 'AirangGo';
        const service = await import('@/services/shopro.service');
        await inRollback(async tx => {
            const tag = randomUUID();
            const pending = await service.completeCallback(identity(tag), { refresh_token: 'r' }, '/trips');
            expect(pending.kind).toBe('pending');
            const pendingId = (pending as { pendingId: string }).pendingId;

            const user = await tx.users.create({ data: { email: `${tag}@example.test` } });
            const done = await service.linkSignedIn(pendingId, user.id);
            expect(done).toMatchObject({ returnPath: '/trips', linkedExisting: true });

            const again = await service.completeCallback(identity(tag), {}, '/');
            expect(again).toMatchObject({ kind: 'signed_in', userId: user.id });

            // The same account cannot take a second SHOPRO identity from the same issuer.
            const other = await service.completeCallback(identity(`${tag}-b`), {}, '/');
            await expect(service.linkSignedIn((other as { pendingId: string }).pendingId, user.id))
                .rejects.toMatchObject({ code: 'already_linked' });
        });
    });

    it('withdrawal clears an account SHOPRO made, keeps its bookings, and is idempotent', async () => {
        process.env.BRAND_NAME = 'AirangGo';
        const service = await import('@/services/shopro.service');
        await inRollback(async tx => {
            const tag = randomUUID();
            const user = await tx.users.create({ data: { email: `${tag}@example.test`, first_name: 'Ji', last_name: 'Kim' } });
            // A trigger may already have made the profile row; either way it ends up holding these.
            await tx.profiles.upsert({ where: { id: user.id },
                update: { email: user.email, full_name: 'Ji Kim', phone: '010-0000-0000' },
                create: { id: user.id, email: user.email, full_name: 'Ji Kim', phone: '010-0000-0000' } });
            await tx.$executeRaw`INSERT INTO identity_links (user_id, provider, external_subject, verified_at, created_user)
                VALUES (${user.id}::uuid, ${ISSUER}, ${tag}, now(), true)`;
            const sale = await tx.flight_bookings.create({ data: { user_id: user.id, pnr: 'PNR1', provider: 'test',
                total_price: 12, currency: 'KRW', status: 'ticketed', booking_reference: `GG-${tag}` } });

            const event = { id: `evt-${tag}`, subject: tag, types: ['withdrawn'], issuedAt: null };
            expect(await service.handleWithdrawal(event)).toBe('cleared');
            expect(await service.handleWithdrawal(event)).toBe('duplicate');

            const after = await tx.users.findUniqueOrThrow({ where: { id: user.id } });
            expect(after).toMatchObject({ email: `withdrawn+${user.id}@withdrawn.invalid`, first_name: null, last_name: null });
            expect(await tx.profiles.findUnique({ where: { id: user.id } })).toMatchObject({ email: null, full_name: null, phone: null });
            expect(await tx.flight_bookings.findUnique({ where: { id: sale.id } })).toMatchObject({ user_id: user.id, booking_reference: `GG-${tag}` });
            expect(await service.findLinkedUser(identity(tag))).toBeNull();
        });
    });

    it('withdrawal only unlinks an account the person had before', async () => {
        process.env.BRAND_NAME = 'AirangGo';
        const service = await import('@/services/shopro.service');
        await inRollback(async tx => {
            const tag = randomUUID();
            const user = await tx.users.create({ data: { email: `${tag}@example.test`, first_name: 'Min' } });
            await tx.$executeRaw`INSERT INTO identity_links (user_id, provider, external_subject, verified_at, created_user)
                VALUES (${user.id}::uuid, ${ISSUER}, ${tag}, now(), false)`;

            expect(await service.handleWithdrawal({ id: `evt-${tag}`, subject: tag, types: [], issuedAt: null })).toBe('unlinked');
            expect(await tx.users.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({ email: `${tag}@example.test`, first_name: 'Min' });
            expect(await service.handleWithdrawal({ id: `evt2-${tag}`, subject: 'nobody', types: [], issuedAt: null })).toBe('no_account');
        });
    });
});
