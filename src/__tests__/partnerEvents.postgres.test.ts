/**
 * Account-deleted events to partners, against a real PostgreSQL and a real HTTP receiver: who is
 * told, what the signed event says, and what each answer from the partner does to the queue.
 *
 * Runs in CI against the staff-auth test database, like `accountDeletion.postgres.test.ts`. Each
 * test runs in a transaction that is rolled back.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { createPublicKey, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';

const state = vi.hoisted(() => {
    const { generateKeyPairSync } = require('crypto') as typeof import('crypto');
    const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding:  { type: 'spki',  format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    return {
        tx: null as Prisma.TransactionClient | null,
        privateKey,
        received: [] as Array<{ contentType: string | undefined; body: string }>,
        status: 202,
    };
});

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
        OIDC_ISSUER: 'https://dev.airanggo.com/api/v2',
        OIDC_PRIVATE_KEY: state.privateKey,
        OIDC_KEY_ID: undefined,
    },
}));

vi.mock('@/lib/redis', () => ({ redis: {} }));

const ISSUER = 'https://dev.airanggo.com/api/v2';
let receiver: http.Server;
let eventsUri = '';

beforeAll(async () => {
    receiver = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            state.received.push({ contentType: req.headers['content-type'], body });
            res.statusCode = state.status;
            res.end(state.status === 400 ? JSON.stringify({ err: 'invalid_key' }) : '');
        });
    });
    await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
    eventsUri = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/events`;
});
afterAll(() => new Promise<void>(resolve => receiver.close(() => resolve())));

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('account-deleted events to partners', () => {
    const db = new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL });
    afterAll(() => db.$disconnect());

    async function inRollback(work: (tx: Prisma.TransactionClient) => Promise<void>) {
        const rollback = new Error('discard partner-event fixtures');
        await expect(db.$transaction(async tx => {
            state.tx = tx;
            await work(tx);
            throw rollback;
        }, { timeout: 30_000 })).rejects.toBe(rollback);
    }

    /** A person who signed in to `partners` with AirangGo, and a partner they never used. */
    async function fixture(tx: Prisma.TransactionClient, partnerUri: string | null) {
        const tag = randomUUID();
        const partner = `partner-${tag}`;
        const stranger = `stranger-${tag}`;
        await tx.$executeRaw`INSERT INTO oauth_clients (client_id, client_secret_hash, name, events_uri)
            VALUES (${partner}, 'x', 'Partner', ${partnerUri}), (${stranger}, 'x', 'Other', ${eventsUri})`;
        const user = await tx.users.create({ data: { email: `${tag}@example.test`, password_hash: 'h' } });
        await tx.$executeRaw`INSERT INTO oauth_consents (user_id, client_id, scopes) VALUES (${user.id}::uuid, ${partner}, '{openid}')`;
        return { user, partner, stranger };
    }

    const rows = (tx: Prisma.TransactionClient, client: string) => tx.$queryRaw<Array<{
        attempts: number; delivered_at: Date | null; failed_at: Date | null; next_attempt_at: Date; last_error: string | null; token: string;
    }>>`SELECT attempts, delivered_at, failed_at, next_attempt_at, last_error, token FROM partner_event_deliveries WHERE client_id = ${client}`;

    it('signs one event for each partner the person used, queues it with the deletion, and delivers it', async () => {
        const service = await import('@/services/partnerEvents.service');
        const { usersRepository } = await import('@/repositories/users.repository');
        const { publicJwks } = await import('@/lib/auth/oidcKeys');
        state.status = 202;
        state.received.length = 0;

        await inRollback(async tx => {
            const { user, partner, stranger } = await fixture(tx, eventsUri);

            const events = await service.accountDeletedEvents(user.id);
            expect(events.map(e => e.clientId)).toEqual([partner]);

            // What the partner verifies: our key from the JWKS it already uses, our issuer, itself
            // as audience, a SET and not an ID token, and the subject it received at sign-in.
            const [{ token }] = events;
            const jwk = publicJwks().keys[0];
            const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
            expect(header).toMatchObject({ alg: 'RS256', typ: 'secevent+jwt', kid: jwk.kid });
            const claims = jwt.verify(token, createPublicKey({ key: jwk as unknown as import('crypto').JsonWebKey, format: 'jwk' }), {
                algorithms: ['RS256'], issuer: ISSUER, audience: partner,
            }) as jwt.JwtPayload;
            expect(claims.exp).toBeUndefined();
            expect(claims.jti).toBe(events[0].jti);
            expect(claims.events).toEqual({
                [service.ACCOUNT_DELETED_EVENT]: { subject: { format: 'iss_sub', iss: ISSUER, sub: user.id } },
            });

            await usersRepository.deleteAccountData(user.id, events);
            expect(await rows(tx, partner)).toHaveLength(1);
            expect(await rows(tx, stranger)).toHaveLength(0);

            expect(await service.deliverDue()).toMatchObject({ delivered: 1 });
            expect(state.received).toEqual([{ contentType: 'application/secevent+jwt', body: token }]);
            expect((await rows(tx, partner))[0].delivered_at).not.toBeNull();

            // Delivered once: a second run sends nothing.
            expect(await service.deliverDue()).toMatchObject({ delivered: 0, retrying: 0, failed: 0 });
        });
    });

    it('tries again later when the partner is down, and stops on a refusal', async () => {
        const service = await import('@/services/partnerEvents.service');
        const { usersRepository } = await import('@/repositories/users.repository');

        await inRollback(async tx => {
            const { user, partner } = await fixture(tx, eventsUri);
            await usersRepository.deleteAccountData(user.id, await service.accountDeletedEvents(user.id));

            state.status = 503;
            expect(await service.deliverDue()).toMatchObject({ retrying: 1 });
            let [row] = await rows(tx, partner);
            expect(row).toMatchObject({ attempts: 1, delivered_at: null, failed_at: null });
            expect(row.last_error).toContain('503');
            expect(row.next_attempt_at.getTime()).toBeGreaterThan(Date.now() - 5_000);

            // Not due again until its backoff has passed.
            expect(await service.deliverDue()).toMatchObject({ retrying: 0, delivered: 0 });

            await tx.$executeRaw`UPDATE partner_event_deliveries SET next_attempt_at = now() - interval '1 minute' WHERE client_id = ${partner}`;
            state.status = 400;
            expect(await service.deliverDue()).toMatchObject({ failed: 1 });
            [row] = await rows(tx, partner);
            expect(row.failed_at).not.toBeNull();
            expect(row.last_error).toContain('invalid_key');
        });
    });

    it('keeps events for a partner with no address yet, without counting attempts', async () => {
        const service = await import('@/services/partnerEvents.service');
        const { usersRepository } = await import('@/repositories/users.repository');
        state.received.length = 0;

        await inRollback(async tx => {
            const { user, partner } = await fixture(tx, null);
            await usersRepository.deleteAccountData(user.id, await service.accountDeletedEvents(user.id));

            expect(await service.deliverDue()).toMatchObject({ delivered: 0, retrying: 0, failed: 0 });
            expect(await rows(tx, partner)).toMatchObject([{ attempts: 0, delivered_at: null, failed_at: null }]);
            expect(state.received).toEqual([]);
        });
    });
});

describe('backoff', () => {
    it('doubles from one minute and stops growing at six hours', async () => {
        const { backoffMinutes } = await import('@/services/partnerEvents.service');
        expect([1, 2, 3, 4].map(backoffMinutes)).toEqual([1, 2, 4, 8]);
        expect(backoffMinutes(20)).toBe(360);
    });
});
