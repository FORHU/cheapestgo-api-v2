/**
 * SHOPRO's account-deletion event, end to end over HTTP against a real PostgreSQL, with a stand-in
 * SHOPRO that publishes its keys and signs the events.
 *
 * SHOPRO marks a deletion request completed only on HTTP 200 with
 * `{ "eventId": "<jti>", "status": "completed" }` (their message of 2026-12-31). These tests hold
 * the answer to that, for each way an event can arrive: first send, resend, two sends at once, a
 * member we don't know, a bad signature, the wrong audience, a failure part way and its retry,
 * an account SHOPRO made and one the person had before.
 *
 * Runs in CI against the staff-auth test database. Fixtures carry a unique tag and are removed
 * afterwards; the requests run on their own connections, as they do in production, so the lock
 * that makes two sends at once safe is the real one.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';

const state = vi.hoisted(() => ({ issuer: '', store: new Map<string, string>(), sets: new Map<string, Set<string>>() }));

vi.mock('@/config', () => ({
    config: {
        NODE_ENV: 'test',
        JWT_SECRET: 'test-session-secret',
        JWT_REFRESH_EXPIRES_IN: '7d',
        SITE_URL: 'https://airanggo.com',
        get SHOPRO_ISSUER() { return state.issuer; },
        SHOPRO_CLIENT_ID: 'airanggo-qa',
        SHOPRO_CLIENT_SECRET: 'secret',
        SHOPRO_REDIRECT_URI: 'https://dev.airanggo.com/api/v2/auth/shopro/callback',
    },
}));

vi.mock('@/lib/prisma', async () => {
    const { PrismaClient } = await import('@prisma/client');
    return { prisma: new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL }) };
});

vi.mock('@/lib/redis', () => ({
    redis: {
        set: async (k: string, v: string) => { state.store.set(k, v); return 'OK'; },
        get: async (k: string) => state.store.get(k) ?? null,
        del: async (...ks: string[]) => ks.filter(k => state.store.delete(k) || state.sets.delete(k)).length,
        smembers: async (k: string) => [...(state.sets.get(k) ?? [])],
        sadd: async () => 1,
        expire: async () => 1,
    },
}));

const CLIENT = 'airanggo-qa';
const KID = 'shopro-qa-key';
let key: KeyObject;
let shopro: Server;
let api: Server;
let base = '';

const event = (sub: string, jti = randomUUID(), opts: { aud?: string; signer?: KeyObject } = {}) => jwt.sign({
    iss: state.issuer, aud: opts.aud ?? CLIENT, jti, iat: Math.floor(Date.now() / 1000),
    events: { 'https://schemas.openid.net/secevent/risc/event-type/account-purged': { subject: { format: 'iss_sub', iss: state.issuer, sub } } },
}, opts.signer ?? key, { algorithm: 'RS256', keyid: KID, header: { typ: 'secevent+jwt', alg: 'RS256', kid: KID } });

const send = (token: string) => fetch(`${base}/api/v2/auth/shopro/withdrawal`, {
    method: 'POST', headers: { 'content-type': 'application/secevent+jwt' }, body: token,
});

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('SHOPRO deletion events over HTTP and PostgreSQL', () => {
    let db: typeof import('@/lib/prisma')['prisma'];
    const tag = randomBytes(4).toString('hex');
    const users: string[] = [];

    beforeAll(async () => {
        process.env.BRAND_NAME = 'AirangGo';
        const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
        key = pair.privateKey;
        const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: KID, use: 'sig', alg: 'RS256' };
        shopro = createServer((req, res) => {
            const json = (body: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
            if (req.url === '/realms/shopro/.well-known/openid-configuration') {
                return json({
                    issuer: state.issuer,
                    authorization_endpoint: `${state.issuer}/protocol/openid-connect/auth`,
                    token_endpoint: `${state.issuer}/protocol/openid-connect/token`,
                    jwks_uri: `${state.issuer}/protocol/openid-connect/certs`,
                });
            }
            if (req.url === '/realms/shopro/protocol/openid-connect/certs') return json({ keys: [jwk] });
            res.writeHead(404); res.end();
        });
        await new Promise<void>(r => shopro.listen(0, '127.0.0.1', () => r()));
        state.issuer = `http://127.0.0.1:${(shopro.address() as AddressInfo).port}/realms/shopro`;

        ({ prisma: db } = await import('@/lib/prisma'));
        const { default: router } = await import('@/routes/shopro.route');
        const app = express();
        app.use(express.json());
        app.use('/api/v2/auth/shopro', router);
        api = app.listen(0, '127.0.0.1');
        await new Promise(r => api.once('listening', r));
        base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS withdrawal_fail_once ON users`);
        await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS withdrawal_fail_once()`);
        await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS withdrawal_fail_seq`);
        await db.$executeRaw`DELETE FROM partner_identity_events WHERE provider = ${state.issuer}`;
        await db.$executeRaw`DELETE FROM identity_links WHERE provider = ${state.issuer}`;
        for (const id of users) await db.$executeRaw`DELETE FROM users WHERE id = ${id}::uuid`;
        await db.$disconnect();
        api?.close();
        shopro?.close();
    });

    /** An account linked to a SHOPRO member: one SHOPRO made (no email), or one the person had. */
    async function linkedAccount(createdUser: boolean) {
        const id = randomUUID();
        const sub = `member-${tag}-${randomBytes(3).toString('hex')}`;
        const email = createdUser ? `partner+${id}@no-email.invalid` : `own-${tag}-${randomBytes(3).toString('hex')}@example.test`;
        await db.users.create({ data: { id, email, role: 'user', first_name: 'Min', password_hash: createdUser ? null : 'x' } });
        users.push(id);
        await db.$executeRaw`
            INSERT INTO identity_links (user_id, provider, external_subject, verified_at, created_user)
            VALUES (${id}::uuid, ${state.issuer}, ${sub}, now(), ${createdUser})`;
        return { id, sub, email };
    }

    const linkCount = async (sub: string) =>
        (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM identity_links WHERE provider = ${state.issuer} AND external_subject = ${sub}`)[0].n;
    const eventRow = async (jti: string) =>
        (await db.$queryRaw<{ outcome: string | null; completed: boolean }[]>`
            SELECT outcome, completed_at IS NOT NULL AS completed FROM partner_identity_events WHERE provider = ${state.issuer} AND event_id = ${jti}`)[0];
    const audits = async (jti: string) =>
        (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM oauth_events WHERE event = 'shopro_withdrawal' AND detail->>'event_id' = ${jti}`)[0].n;

    it('answers 200 with the event id and "completed" once an account SHOPRO made is cleared', async () => {
        const account = await linkedAccount(true);
        const jti = randomUUID();
        const res = await send(event(account.sub, jti));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ eventId: jti, status: 'completed' });

        const user = await db.users.findUniqueOrThrow({ where: { id: account.id } });
        expect(user).toMatchObject({ email: `withdrawn+${account.id}@withdrawn.invalid`, first_name: null });
        expect(await linkCount(account.sub)).toBe(0);
        expect(await eventRow(jti)).toEqual({ outcome: 'cleared', completed: true });
        // Every session the account held is refused from now on.
        expect(state.store.get(`session:revoked-before:${account.id}`)).toEqual(expect.any(String));
    });

    it('answers a resend the same way, and changes nothing the second time', async () => {
        const account = await linkedAccount(true);
        const jti = randomUUID();
        const token = event(account.sub, jti);
        expect((await send(token)).status).toBe(200);
        const again = await send(token);
        expect(again.status).toBe(200);
        expect(await again.json()).toEqual({ eventId: jti, status: 'completed' });
        expect(await audits(jti)).toBe(1);
    });

    it('handles two sends of one event at once exactly once, and answers both completed', async () => {
        const account = await linkedAccount(true);
        const jti = randomUUID();
        const token = event(account.sub, jti);
        const answers = await Promise.all([send(token), send(token), send(token)]);
        expect(answers.map(a => a.status)).toEqual([200, 200, 200]);
        for (const a of answers) expect(await a.json()).toEqual({ eventId: jti, status: 'completed' });
        expect(await audits(jti)).toBe(1);
        expect(await eventRow(jti)).toEqual({ outcome: 'cleared', completed: true });
    });

    it('answers completed for a member who has no account here, because there is nothing to delete', async () => {
        const jti = randomUUID();
        const res = await send(event(`stranger-${tag}`, jti));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ eventId: jti, status: 'completed' });
        expect(await eventRow(jti)).toEqual({ outcome: 'no_account', completed: true });
    });

    it('only unlinks an account the person had before linking SHOPRO', async () => {
        const account = await linkedAccount(false);
        const jti = randomUUID();
        const res = await send(event(account.sub, jti));
        expect(await res.json()).toEqual({ eventId: jti, status: 'completed' });
        expect(await db.users.findUniqueOrThrow({ where: { id: account.id } })).toMatchObject({ email: account.email, first_name: 'Min' });
        expect(await linkCount(account.sub)).toBe(0);
        expect(await eventRow(jti)).toEqual({ outcome: 'unlinked', completed: true });
    });

    it('refuses an event signed by anyone but SHOPRO, or addressed to another client, and records nothing', async () => {
        const account = await linkedAccount(true);
        const forger = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
        const forged = randomUUID();
        const misaddressed = randomUUID();

        const a = await send(event(account.sub, forged, { signer: forger }));
        expect(a.status).toBe(400);
        expect(await a.json()).toMatchObject({ err: 'invalid_request' });
        const b = await send(event(account.sub, misaddressed, { aud: 'someone-else' }));
        expect(b.status).toBe(400);
        expect(await b.json()).toMatchObject({ err: 'invalid_audience' });
        expect((await send('not a token')).status).toBe(400);

        expect(await eventRow(forged)).toBeUndefined();
        expect(await eventRow(misaddressed)).toBeUndefined();
        expect(await linkCount(account.sub)).toBe(1);
    });

    it('answers 500 when the deletion fails part way, keeps nothing half done, and completes on the retry', async () => {
        const account = await linkedAccount(true);
        // The first change to this account fails; every one after it goes through.
        await db.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS withdrawal_fail_seq`);
        await db.$executeRawUnsafe(`
            CREATE OR REPLACE FUNCTION withdrawal_fail_once() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF NEW.id = '${account.id}'::uuid AND nextval('withdrawal_fail_seq') = 1 THEN
                    RAISE EXCEPTION 'simulated failure part way';
                END IF;
                RETURN NEW;
            END $$`);
        await db.$executeRawUnsafe(`CREATE TRIGGER withdrawal_fail_once BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION withdrawal_fail_once()`);

        const jti = randomUUID();
        const token = event(account.sub, jti);
        const first = await send(token);
        expect(first.status).toBe(500);
        expect(await first.json()).not.toHaveProperty('status');
        // Nothing half done: still linked, still named, and the event not complete.
        expect(await linkCount(account.sub)).toBe(1);
        expect(await db.users.findUniqueOrThrow({ where: { id: account.id } })).toMatchObject({ first_name: 'Min' });
        expect(await eventRow(jti)).toEqual({ outcome: null, completed: false });

        const retry = await send(token);
        expect(retry.status).toBe(200);
        expect(await retry.json()).toEqual({ eventId: jti, status: 'completed' });
        expect(await eventRow(jti)).toEqual({ outcome: 'cleared', completed: true });
        expect(await linkCount(account.sub)).toBe(0);
    });
});
