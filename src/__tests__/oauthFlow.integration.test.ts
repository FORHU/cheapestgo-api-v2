/**
 * The whole authorization-code flow over real HTTP: authorize → code → token → userinfo.
 *
 * The unit tests beside this one check each rule in isolation. This checks that they compose
 * into a flow a partner can actually complete — the thing that is easy to have every piece of
 * and still not have. It drives a real Express server with `fetch`, the way
 * `admin.mount.order.test.ts` does, and verifies the ID token **against the JWKS the server
 * itself serves**, not against a key handed to the test. That is the claim being made to
 * Shopro: a third party holding nothing but our public document can verify our tokens.
 *
 * Postgres and Redis are faked, because what is under test is the protocol, not their drivers.
 * Everything between the request and those two stores is the real code.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import { createHash, randomBytes, createPublicKey, createVerify, generateKeyPairSync } from 'crypto';
import type { JsonWebKey } from 'crypto';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const ISSUER       = 'http://127.0.0.1/api/v2';
const JWT_SECRET   = 'test-session-secret';
const CLIENT_ID    = 'shopro';
const REDIRECT_URI = 'https://shopro.co.kr/auth/callback';
const USER_ID      = '11111111-1111-1111-1111-111111111111';
const STAFF_ID     = '22222222-2222-2222-2222-222222222222';

// Generated before the mock factories run, so the config mock can hand the key straight over.
const fixture = vi.hoisted(() => {
    const { generateKeyPairSync: gen } = require('crypto') as typeof import('crypto');
    const { privateKey } = gen('rsa', {
        modulusLength: 2048,
        publicKeyEncoding:  { type: 'spki',  format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    return { privateKey, consents: new Set<string>(), store: new Map<string, string>() };
});

vi.mock('@/config', () => ({
    config: {
        NODE_ENV: 'test',
        JWT_SECRET: 'test-session-secret',
        SITE_URL: 'https://airanggo.com',
        OIDC_ISSUER: 'http://127.0.0.1/api/v2',
        OIDC_PRIVATE_KEY: fixture.privateKey,
        OIDC_KEY_ID: undefined,
        REDIS_URL: 'redis://localhost:6379',
    },
}));

// bcrypt's real `compare` against a real hash would be correct but slow in a suite that runs
// it on every token call; the secret check itself is covered in the unit tests.
vi.mock('bcryptjs', () => ({ default: { compare: async (a: string) => a === 'top-secret', hash: async (s: string) => s } }));

vi.mock('@/lib/auth/sessionRevocation', () => ({ isRevoked: async () => false }));

vi.mock('@/lib/redis', () => ({
    redis: {
        set: async (k: string, v: string, _ex?: string, _ttl?: number, nx?: string) => {
            if (nx === 'NX' && fixture.store.has(k)) return null;
            fixture.store.set(k, v);
            return 'OK';
        },
        get:    async (k: string) => fixture.store.get(k) ?? null,
        del:    async (k: string) => (fixture.store.delete(k) ? 1 : 0),
        // The atomicity this flow depends on: read and delete, so a replay finds nothing.
        getdel: async (k: string) => {
            const v = fixture.store.get(k) ?? null;
            fixture.store.delete(k);
            return v;
        },
    },
}));

vi.mock('@/lib/prisma', () => ({
    prisma: {
        $queryRaw: async (strings: TemplateStringsArray, ...vals: unknown[]) => {
            const sql = strings.join(' ? ');

            if (sql.includes('oauth_clients')) {
                return vals[0] === CLIENT_ID ? [{
                    client_id: CLIENT_ID,
                    client_secret_hash: 'top-secret',
                    name: 'Shopro',
                    redirect_uris: [REDIRECT_URI],
                    allowed_scopes: ['openid', 'email', 'profile'],
                    is_active: true,
                }] : [];
            }

            if (sql.includes('oauth_consents')) {
                return fixture.consents.has(`${vals[0]}:${vals[1]}`) ? [{ ok: true }] : [];
            }

            if (sql.includes('FROM users')) {
                if (vals[0] === STAFF_ID) {
                    return [{ id: STAFF_ID, email: 'admin@cheapestgo.com', role: 'admin', banned_at: null, first_name: 'Staff', last_name: null, avatar_url: null }];
                }
                return vals[0] === USER_ID ? [{
                    id: USER_ID, email: 'traveller@example.test', role: 'user', banned_at: null,
                    first_name: 'Kim', last_name: 'Minji', avatar_url: null,
                }] : [];
            }

            return [];
        },
        $executeRaw: async (strings: TemplateStringsArray, ...vals: unknown[]) => {
            const sql = strings.join(' ? ');
            if (sql.includes('INSERT INTO oauth_consents')) fixture.consents.add(`${vals[0]}:${vals[1]}`);
            return 1;
        },
    },
}));

let server: Server;
let base = '';

beforeAll(async () => {
    const { default: oauthRoutes } = await import('@/routes/oauth.route');
    const app = express();
    app.use(cookieParser());
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/api/v2', oauthRoutes);
    await new Promise<void>(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2`;
});

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

/** A session cookie for a user, as the storefront would have set. */
function sessionCookie(userId: string, role = 'user', email = 'traveller@example.test') {
    const token = jwt.sign({ sub: userId, email, role }, JWT_SECRET, { expiresIn: '1h' });
    return `access_token=${token}`;
}

const b64url = (b: Buffer) => b.toString('base64url');

/** `Response.json()` is `unknown` under this tsconfig; one cast here beats one per call. */
const json = async <T>(res: Response): Promise<T> => await res.json() as T;

function pkce() {
    const verifier = b64url(randomBytes(32));
    return { verifier, challenge: b64url(createHash('sha256').update(verifier, 'ascii').digest()) };
}

function authorizeUrl(challenge: string, extra: Record<string, string> = {}) {
    const q = new URLSearchParams({
        response_type: 'code',
        client_id:     CLIENT_ID,
        redirect_uri:  REDIRECT_URI,
        scope:         'openid email profile',
        state:         'st-123',
        nonce:         'no-456',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...extra,
    });
    return `${base}/oauth/authorize?${q}`;
}

/** Run authorize and return the `code` from the Location header. */
async function getCode(challenge: string, cookie: string): Promise<string> {
    const res = await fetch(authorizeUrl(challenge), { headers: { cookie }, redirect: 'manual' });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location')!);
    expect(location.searchParams.get('state')).toBe('st-123');
    return location.searchParams.get('code')!;
}

async function exchange(code: string, verifier: string, overrides: Record<string, string> = {}) {
    const res = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: REDIRECT_URI,
            client_id: CLIENT_ID,
            client_secret: 'top-secret',
            code_verifier: verifier,
            ...overrides,
        }),
    });
    return { status: res.status, body: await json<Record<string, string>>(res) };
}

describe('the partner sign-in flow, end to end', () => {
    it('completes authorize → code → token → userinfo', async () => {
        const { verifier, challenge } = pkce();
        fixture.consents.add(`${USER_ID}:${CLIENT_ID}`);

        const code = await getCode(challenge, sessionCookie(USER_ID));
        const { status, body } = await exchange(code, verifier);

        expect(status).toBe(200);
        expect(body.token_type).toBe('Bearer');
        expect(body.scope).toBe('openid email profile');
        expect(body.refresh_token).toBeTruthy();

        const info = await json<Record<string, string>>(await fetch(`${base}/oauth/userinfo`, {
            headers: { authorization: `Bearer ${body.access_token}` },
        }));

        expect(info.sub).toBe(USER_ID);
        expect(info.email).toBe('traveller@example.test');
        expect(info.name).toBe('Kim Minji');
    });

    it('issues an ID token a third party can verify from the published JWKS alone', async () => {
        const { verifier, challenge } = pkce();
        fixture.consents.add(`${USER_ID}:${CLIENT_ID}`);
        const { body } = await exchange(await getCode(challenge, sessionCookie(USER_ID)), verifier);

        // Exactly what a partner's library does: fetch the document, pick the key by `kid`,
        // verify the signature. Nothing here comes from the server's own source.
        const { keys } = await json<{ keys: JsonWebKey[] & { kid: string }[] }>(
            await fetch(`${base}/.well-known/jwks.json`),
        );
        const [headerB64, payloadB64, sigB64] = body.id_token.split('.');
        const header  = JSON.parse(Buffer.from(headerB64, 'base64url').toString());
        const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());

        const jwk = keys.find(k => k.kid === header.kid);
        if (!jwk) throw new Error(`No key in the JWKS for kid ${header.kid}`);

        const verified = createVerify('RSA-SHA256')
            .update(`${headerB64}.${payloadB64}`)
            .verify(createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sigB64, 'base64url'));

        expect(verified).toBe(true);
        expect(payload.iss).toBe(ISSUER);
        expect(payload.aud).toBe(CLIENT_ID);
        expect(payload.sub).toBe(USER_ID);
        expect(payload.nonce).toBe('no-456');
        expect(payload.auth_time).toBeTypeOf('number');
    });

    it('refuses to redeem the same code twice', async () => {
        const { verifier, challenge } = pkce();
        fixture.consents.add(`${USER_ID}:${CLIENT_ID}`);
        const code = await getCode(challenge, sessionCookie(USER_ID));

        expect((await exchange(code, verifier)).status).toBe(200);

        const replay = await exchange(code, verifier);
        expect(replay.status).toBe(400);
        expect(replay.body.error).toBe('invalid_grant');
    });

    it('refuses a code redeemed with the wrong verifier', async () => {
        const { challenge } = pkce();
        fixture.consents.add(`${USER_ID}:${CLIENT_ID}`);
        const code = await getCode(challenge, sessionCookie(USER_ID));

        const wrong = await exchange(code, b64url(randomBytes(32)));
        expect(wrong.status).toBe(400);
        expect(wrong.body.error).toBe('invalid_grant');
    });

    it('refuses a redirect_uri mismatch in the browser, and never redirects the error', async () => {
        const { challenge } = pkce();
        const res = await fetch(
            authorizeUrl(challenge, { redirect_uri: 'https://evil.test/steal' }),
            { headers: { cookie: sessionCookie(USER_ID) }, redirect: 'manual' },
        );

        // A 302 here would be the delivery mechanism the check exists to prevent.
        expect(res.status).toBe(400);
        expect(res.headers.get('location')).toBeNull();
        expect((await json<{ error: string }>(res)).error).toBe('invalid_request');
    });

    it('refuses an unknown client in the browser rather than redirecting', async () => {
        const { challenge } = pkce();
        const res = await fetch(
            authorizeUrl(challenge, { client_id: 'not-a-partner' }),
            { headers: { cookie: sessionCookie(USER_ID) }, redirect: 'manual' },
        );
        expect(res.status).toBe(400);
        expect((await json<{ error: string }>(res)).error).toBe('invalid_client');
    });

    it('sends an anonymous visitor to the storefront login, carrying the way back', async () => {
        const { challenge } = pkce();
        const res = await fetch(authorizeUrl(challenge), { redirect: 'manual' });

        expect(res.status).toBe(302);
        const location = new URL(res.headers.get('location')!);
        expect(location.origin + location.pathname).toBe('https://airanggo.com/login');
        expect(location.searchParams.get('returnTo')).toContain('/oauth/authorize');
    });

    it('reloads once from our own page when a partner-started request carries no cookie', async () => {
        // Password sign-in sets the session SameSite=Strict, which the browser withholds from a
        // navigation the partner's site started. One reload from our page is same-site and gets it.
        const { challenge } = pkce();
        const url = authorizeUrl(challenge);
        const res = await fetch(url, { headers: { 'sec-fetch-site': 'cross-site' }, redirect: 'manual' });

        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const html = await res.text();
        const refresh = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html);
        expect(refresh).not.toBeNull();
        const target = new URL(refresh![1].replace(/&amp;/g, '&'));
        expect(target.pathname).toBe('/api/v2/oauth/authorize');
        expect(target.searchParams.get('state')).toBe('st-123');
        expect(target.searchParams.get('code_challenge')).toBe(challenge);
        expect(target.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    });

    it('goes to login on the reloaded, same-origin request when there is still no session', async () => {
        const { challenge } = pkce();
        const res = await fetch(authorizeUrl(challenge), { headers: { 'sec-fetch-site': 'same-origin' }, redirect: 'manual' });

        expect(res.status).toBe(302);
        expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
    });

    it('skips the reload when the partner-started request already carries a session', async () => {
        fixture.consents.add(`${USER_ID}:${CLIENT_ID}`);
        const { challenge } = pkce();
        const res = await fetch(authorizeUrl(challenge), {
            headers: { 'sec-fetch-site': 'cross-site', cookie: sessionCookie(USER_ID) }, redirect: 'manual',
        });

        expect(res.status).toBe(302);
        expect(new URL(res.headers.get('location')!).searchParams.get('code')).toBeTruthy();
    });

    it('does not reload on prompt=login, which asks for a fresh sign-in anyway', async () => {
        const { challenge } = pkce();
        const res = await fetch(authorizeUrl(challenge, { prompt: 'login' }), {
            headers: { 'sec-fetch-site': 'cross-site' }, redirect: 'manual',
        });

        expect(res.status).toBe(302);
        expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
    });

    it('escapes the partner query in the reload page', async () => {
        const { challenge } = pkce();
        const res = await fetch(authorizeUrl(challenge, { state: '"><script>x</script>' }), {
            headers: { 'sec-fetch-site': 'cross-site' }, redirect: 'manual',
        });
        const html = await res.text();
        expect(html).not.toContain('<script>');
        expect(html).not.toMatch(/content="0;url=[^"]*"[^>]*"/);
    });

    it('shows the consent screen once, then never again', async () => {
        fixture.consents.delete(`${USER_ID}:${CLIENT_ID}`);
        const { challenge } = pkce();

        const first = await fetch(authorizeUrl(challenge), { headers: { cookie: sessionCookie(USER_ID) }, redirect: 'manual' });
        expect(new URL(first.headers.get('location')!).pathname).toBe('/oauth/consent');

        await fetch(`${base}/oauth/consent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: sessionCookie(USER_ID) },
            body: JSON.stringify({ client_id: CLIENT_ID, scope: 'openid email profile' }),
        });

        const second = await fetch(authorizeUrl(challenge), { headers: { cookie: sessionCookie(USER_ID) }, redirect: 'manual' });
        expect(new URL(second.headers.get('location')!).searchParams.get('code')).toBeTruthy();
    });

    it('refuses a staff account — a back-office session must not become a partner identity', async () => {
        fixture.consents.add(`${STAFF_ID}:${CLIENT_ID}`);
        const { challenge } = pkce();

        const res = await fetch(authorizeUrl(challenge), {
            headers: { cookie: sessionCookie(STAFF_ID, 'admin', 'admin@cheapestgo.com') },
            redirect: 'manual',
        });

        const location = new URL(res.headers.get('location')!);
        expect(location.searchParams.get('error')).toBe('access_denied');
        expect(location.searchParams.get('code')).toBeNull();
    });

    it('re-authenticates on prompt=login even with a live session', async () => {
        fixture.consents.add(`${USER_ID}:${CLIENT_ID}`);
        const { challenge } = pkce();

        const res = await fetch(authorizeUrl(challenge, { prompt: 'login' }), {
            headers: { cookie: sessionCookie(USER_ID) }, redirect: 'manual',
        });
        expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
    });

    it('rejects a token request with a bad client secret', async () => {
        const { verifier, challenge } = pkce();
        fixture.consents.add(`${USER_ID}:${CLIENT_ID}`);
        const code = await getCode(challenge, sessionCookie(USER_ID));

        const res = await exchange(code, verifier, { client_secret: 'wrong' });
        expect(res.status).toBe(401);
        expect(res.body.error).toBe('invalid_client');
    });

    it('rotates refresh tokens, so a leaked one is usable at most once', async () => {
        const { verifier, challenge } = pkce();
        fixture.consents.add(`${USER_ID}:${CLIENT_ID}`);
        const first = await exchange(await getCode(challenge, sessionCookie(USER_ID)), verifier);

        const refreshed = await fetch(`${base}/oauth/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: first.body.refresh_token,
                client_id: CLIENT_ID,
                client_secret: 'top-secret',
            }),
        });
        expect(refreshed.status).toBe(200);
        const next = await json<Record<string, string>>(refreshed);
        expect(next.refresh_token).not.toBe(first.body.refresh_token);

        // The old one is gone.
        const reuse = await fetch(`${base}/oauth/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: first.body.refresh_token,
                client_id: CLIENT_ID,
                client_secret: 'top-secret',
            }),
        });
        expect(reuse.status).toBe(400);
    });

    it('serves a discovery document that advertises S256 and refuses plain', async () => {
        const doc = await json<Record<string, unknown>>(await fetch(`${base}/.well-known/openid-configuration`));
        expect(doc.issuer).toBe(ISSUER);
        expect(doc.code_challenge_methods_supported).toEqual(['S256']);
        expect(doc.response_types_supported).toEqual(['code']);
        expect(doc.id_token_signing_alg_values_supported).toEqual(['RS256']);
    });

    it('refuses userinfo without a bearer token, and says how to authenticate', async () => {
        const res = await fetch(`${base}/oauth/userinfo`);
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer');
    });
});

// Keeps the unused import honest: the fixture generates its key through `require` so that it
// can run inside a hoisted factory, and this is the type-level reference to the same API.
void generateKeyPairSync;
