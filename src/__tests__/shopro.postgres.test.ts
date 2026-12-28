/**
 * The account changes SHOPRO sign-in makes, against a real PostgreSQL: the account a first visit
 * makes, connecting SHOPRO to an account the person already had (and merging the first one into
 * it), the one-link rules the unique indexes enforce, and what a withdrawal clears and keeps.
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
        del: async (...ks: string[]) => ks.filter(k => state.store.delete(k)).length,
        sadd: async () => 1,
        expire: async () => 1,
        smembers: async () => [],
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

    it('makes an account with no email on a first visit, and signs the same account straight back in', async () => {
        process.env.BRAND_NAME = 'AirangGo';
        const service = await import('@/services/shopro.service');
        const { isDeliverableEmail, publicEmail } = await import('@/lib/users/accountEmail');
        await inRollback(async tx => {
            const tag = randomUUID();
            const first = await service.completeCallback(identity(tag), { refresh_token: 'r' });
            expect(first).toMatchObject({ created: true, merged: false });
            expect(first.sso).toEqual(expect.any(String));

            const user = await tx.users.findUniqueOrThrow({ where: { id: first.user.id } });
            expect(user.email).toBe(`partner+${user.id}@no-email.invalid`);
            expect(isDeliverableEmail(user.email)).toBe(false);
            expect(publicEmail(user.email)).toBeNull();
            expect(user.password_hash).toBeNull();
            // The profile a trigger makes from the user row does not keep the placeholder.
            expect(await tx.profiles.findUnique({ where: { id: user.id } })).toMatchObject({ email: null });
            const [link] = await tx.$queryRaw<{ created_user: boolean }[]>`
                SELECT created_user FROM identity_links WHERE user_id = ${user.id}::uuid`;
            expect(link.created_user).toBe(true);

            const again = await service.completeCallback(identity(tag), {});
            expect(again).toMatchObject({ created: false, user: { id: user.id } });
        });
    });

    it('connects SHOPRO to the account signed in to, merging the account a first visit made, bookings and all', async () => {
        process.env.BRAND_NAME = 'AirangGo';
        const service = await import('@/services/shopro.service');
        await inRollback(async tx => {
            const tag = randomUUID();
            const made = (await service.completeCallback(identity(tag), {})).user;
            await tx.users.update({ where: { id: made.id }, data: { first_name: 'Ji', last_name: 'Kim' } });
            await tx.profiles.update({ where: { id: made.id }, data: { phone: '010-0000-0000' } });
            const sale = await tx.flight_bookings.create({ data: { user_id: made.id, pnr: 'PNR1', provider: 'test',
                total_price: 12, currency: 'KRW', status: 'ticketed', booking_reference: `GG-${tag}` } });
            await tx.saved_trips.create({ data: { user_id: made.id, type: 'hotel', title: 'Busan', deep_link: '/hotels/2' } });

            const own = await tx.users.create({ data: { email: `${tag}@example.test`, password_hash: 'h', first_name: 'Jiwoo' } });
            const done = await service.completeCallback(identity(tag), {}, { linkTo: own.id });
            expect(done).toMatchObject({ merged: true, created: false, sso: null, user: { id: own.id } });

            // Everything moved; the person's own details win, blanks are filled.
            expect(await tx.flight_bookings.findUnique({ where: { id: sale.id } })).toMatchObject({ user_id: own.id, booking_reference: `GG-${tag}` });
            expect(await tx.saved_trips.count({ where: { user_id: own.id } })).toBe(1);
            expect(await tx.users.findUniqueOrThrow({ where: { id: own.id } })).toMatchObject({
                email: `${tag}@example.test`, first_name: 'Jiwoo', last_name: 'Kim',
            });
            expect(await tx.profiles.findUnique({ where: { id: own.id } })).toMatchObject({ phone: '010-0000-0000' });

            // SHOPRO now names the person's own account, as one they had before; the other is closed.
            expect(await service.findLinkedUser(identity(tag))).toBe(own.id);
            const [link] = await tx.$queryRaw<{ created_user: boolean }[]>`SELECT created_user FROM identity_links WHERE user_id = ${own.id}::uuid`;
            expect(link.created_user).toBe(false);
            expect(await tx.users.findUniqueOrThrow({ where: { id: made.id } })).toMatchObject({ email: `deleted+${made.id}@deleted.invalid`, first_name: null });

            // From now on the Travel button signs in the person's own account.
            expect(await service.completeCallback(identity(tag), {})).toMatchObject({ created: false, user: { id: own.id } });
        });
    });

    it('never moves SHOPRO off an account someone signs in to on their own, and keeps one SHOPRO per account', async () => {
        process.env.BRAND_NAME = 'AirangGo';
        const service = await import('@/services/shopro.service');
        await inRollback(async tx => {
            const tag = randomUUID();
            const first = await tx.users.create({ data: { email: `${tag}-a@example.test`, password_hash: 'h' } });
            const second = await tx.users.create({ data: { email: `${tag}-b@example.test`, password_hash: 'h' } });
            await service.completeCallback(identity(tag), {}, { linkTo: first.id });
            expect(await service.findLinkedUser(identity(tag))).toBe(first.id);

            await expect(service.completeCallback(identity(tag), {}, { linkTo: second.id }))
                .rejects.toMatchObject({ code: 'linked_elsewhere' });
            await expect(service.completeCallback(identity(`${tag}-other`), {}, { linkTo: first.id }))
                .rejects.toMatchObject({ code: 'already_linked' });

            // A first-visit account cannot be merged into an account that already has another SHOPRO.
            await service.completeCallback(identity(`${tag}-new`), {});
            await expect(service.completeCallback(identity(`${tag}-new`), {}, { linkTo: first.id }))
                .rejects.toMatchObject({ code: 'already_linked' });
            expect(await service.findLinkedUser(identity(`${tag}-new`))).not.toBe(first.id);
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
