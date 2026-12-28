/**
 * What deleting an account removes and keeps, against a real PostgreSQL, and that a later SHOPRO
 * sign-in by the same person starts as a new visitor rather than reviving the deleted account.
 *
 * Runs in CI against the staff-auth test database, like `shopro.postgres.test.ts`. Each test runs
 * in a transaction that is rolled back.
 */

import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

const state = vi.hoisted(() => ({ tx: null as Prisma.TransactionClient | null, store: new Map<string, string>() }));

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

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('deleting an account in PostgreSQL', () => {
    const db = new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL });
    afterAll(() => db.$disconnect());

    async function inRollback(work: (tx: Prisma.TransactionClient) => Promise<void>) {
        const rollback = new Error('discard deletion fixtures');
        await expect(db.$transaction(async tx => {
            state.tx = tx;
            await work(tx);
            throw rollback;
        }, { timeout: 20_000 })).rejects.toBe(rollback);
    }

    it('removes personal data and the SHOPRO link, keeps bookings, and a later SHOPRO sign-in starts clean', async () => {
        process.env.BRAND_NAME = 'AirangGo';
        const { usersRepository } = await import('@/repositories/users.repository');
        const { AuthRepository } = await import('@/repositories/auth.repository');
        const shopro = await import('@/services/shopro.service');

        await inRollback(async tx => {
            const tag = randomUUID();
            const email = `${tag}@example.test`;
            const user = await tx.users.create({ data: { email, first_name: 'Ji', last_name: 'Kim', password_hash: 'h' } });
            await tx.profiles.upsert({ where: { id: user.id },
                update: { email, full_name: 'Ji Kim', phone: '010-0000-0000', preferences: { currency: 'KRW' } },
                create: { id: user.id, email, full_name: 'Ji Kim', phone: '010-0000-0000', preferences: { currency: 'KRW' } } });
            await tx.$executeRaw`INSERT INTO identity_links (user_id, provider, external_subject, verified_at, created_user)
                VALUES (${user.id}::uuid, ${ISSUER}, ${tag}, now(), true)`;
            const clientId = `client-${tag}`;
            await tx.$executeRaw`INSERT INTO oauth_clients (client_id, client_secret_hash, name) VALUES (${clientId}, 'x', 'Test')`;
            await tx.$executeRaw`INSERT INTO oauth_consents (user_id, client_id, scopes) VALUES (${user.id}::uuid, ${clientId}, '{openid}')`;
            await tx.saved_trips.create({ data: { user_id: user.id, type: 'hotel', title: 'Seoul', deep_link: '/hotels/1' } });
            const sale = await tx.flight_bookings.create({ data: { user_id: user.id, pnr: 'PNR1', provider: 'test',
                total_price: 12, currency: 'KRW', status: 'ticketed' } });

            await usersRepository.deleteAccountData(user.id);

            const after = await tx.users.findUniqueOrThrow({ where: { id: user.id } });
            expect(after).toMatchObject({
                email: `deleted+${user.id}@deleted.invalid`, password_hash: null, first_name: null, last_name: null, birth_date: null,
            });
            expect(await tx.profiles.findUnique({ where: { id: user.id } }))
                .toMatchObject({ email: null, full_name: null, phone: null, preferences: {} });
            expect(await tx.saved_trips.count({ where: { user_id: user.id } })).toBe(0);
            const [links] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM identity_links WHERE user_id = ${user.id}::uuid`;
            const [consents] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM oauth_consents WHERE user_id = ${user.id}::uuid`;
            expect(Number(links.n)).toBe(0);
            expect(Number(consents.n)).toBe(0);
            // The booking stays, still pointing at the account row.
            expect(await tx.flight_bookings.findUnique({ where: { id: sale.id } })).toMatchObject({ user_id: user.id, pnr: 'PNR1' });

            // The same SHOPRO member comes back: no link, so a new account, never the deleted one.
            expect(await shopro.findLinkedUser(identity(tag))).toBeNull();
            const again = await shopro.completeCallback(identity(tag), { refresh_token: 'r' });
            expect(again.created).toBe(true);
            expect(again.user.id).not.toBe(user.id);
            // The old address is free again, and cannot reach the deleted account.
            const proved = await new AuthRepository().findOrCreateByVerifiedEmail(email);
            expect(proved.created).toBe(true);
            expect(proved.user.id).not.toBe(user.id);
        });
    });
});
