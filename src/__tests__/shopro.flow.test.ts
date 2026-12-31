/**
 * SHOPRO sign-in, end to end over real HTTP, against a stand-in SHOPRO.
 *
 * The stand-in is a separate HTTP server that behaves as SHOPRO's guide describes its side:
 * discovery, a published key set, authorize with consent, a token endpoint that checks the
 * client secret, the registered callback and the PKCE verifier, and refresh. Our side finds all
 * of it through discovery, the way it will find SHOPRO's.
 *
 * Each row of the guide's verification table has a test here: first visit (an account is made and
 * signed in, with no form on the way), connecting an account the person already had, repeat sign-in,
 * callback or environment mismatch, consent denied, code expired, revalidation failure, and the
 * withdrawal event. Postgres and Redis are in-memory stand-ins; `shopro.postgres.test.ts` runs
 * the account changes against a real database.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import { createServer, type Server } from 'http';
import { createHash, generateKeyPairSync, randomBytes, type KeyObject } from 'crypto';
import type { AddressInfo } from 'net';

const fx = vi.hoisted(() => ({
    shoproBase:  '',
    brand:       'AirangGo',
    store:       new Map<string, string>(),
    sets:        new Map<string, Set<string>>(),
    users:       new Map<string, { id: string; email: string; role: string; banned_at: Date | null; password_hash: string | null; first_name: string | null }>(),
    links:       [] as Array<{ user_id: string; provider: string; external_subject: string; created_user: boolean }>,
    events:      new Map<string, { completed_at: Date | null; outcome: string | null }>(),
    audit:       [] as Array<{ event: string; detail: Record<string, unknown> }>,
    mail:        [] as Array<{ to: string; html: string }>,
}));

vi.mock('@/services/emailConfirmation.service', () => ({
    // Address confirmation has its own PostgreSQL test (emailConfirmation.postgres.test.ts).
    isEmailVerified:    async () => true,
    markEmailVerified:  async () => undefined,
    secureGoogleSignIn: async () => ({ passwordCleared: false }),
}));
vi.mock('@/config', () => ({
    config: {
        NODE_ENV: 'test',
        JWT_SECRET: 'test-session-secret',
        JWT_REFRESH_SECRET: 'test-refresh-secret',
        JWT_EXPIRES_IN: '1d',
        JWT_REFRESH_EXPIRES_IN: '7d',
        SITE_URL: 'https://airanggo.com',
        API_URL: 'https://airanggo.com',
        get SHOPRO_ISSUER() { return `${fx.shoproBase}/realms/shopro`; },
        SHOPRO_CLIENT_ID: 'airanggo-web',
        SHOPRO_CLIENT_SECRET: 'shopro-test-secret',
        SHOPRO_REDIRECT_URI: 'https://airanggo.com/api/v2/auth/shopro/callback',
    },
}));

vi.mock('@/lib/redis', () => ({
    redis: {
        set: async (k: string, v: string, ...args: unknown[]) => {
            if (args.includes('NX') && fx.store.has(k)) return null;
            fx.store.set(k, v);
            return 'OK';
        },
        get: async (k: string) => fx.store.get(k) ?? null,
        del: async (...keys: string[]) => keys.filter(k => fx.store.delete(k) || fx.sets.delete(k)).length,
        sadd: async (k: string, member: string) => {
            const set = fx.sets.get(k) ?? new Set<string>();
            set.add(member);
            fx.sets.set(k, set);
            return 1;
        },
        smembers: async (k: string) => [...(fx.sets.get(k) ?? [])],
        expire: async () => 1,
    },
}));

vi.mock('@/lib/email/mailer', () => ({
    mailConfigured: () => true,
    sendMail: async (m: { to: string; html: string }) => { fx.mail.push(m); return { ok: true }; },
}));

vi.mock('@/lib/prisma', () => {
    const sql = (s: TemplateStringsArray) => s.join('?').replace(/\s+/g, ' ');
    const users = {
        findUnique: async ({ where }: { where: { id?: string; email?: string } }) =>
            [...fx.users.values()].find(u => (where.id && u.id === where.id) || (where.email && u.email === where.email)) ?? null,
        findFirst: async () => null,
        create: async ({ data }: { data: { id?: string; email: string; role: string } }) => {
            const user = { id: data.id ?? crypto.randomUUID(), email: data.email, role: data.role, banned_at: null, password_hash: null, first_name: null };
            fx.users.set(user.id, user);
            return user;
        },
        update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            const user = { ...fx.users.get(where.id)!, ...data } as never;
            fx.users.set(where.id, user);
            return user;
        },
    };
    const client: Record<string, unknown> = {
        users,
        profiles: { upsert: async () => ({}), updateMany: async () => ({ count: 1 }) },
        $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
            const q = sql(s);
            if (q.includes('FROM identity_links WHERE provider = ? AND external_subject = ?')) {
                return fx.links.filter(l => l.provider === v[0] && l.external_subject === v[1]);
            }
            if (q.includes('FROM identity_links WHERE user_id = ?::uuid AND provider = ?')) {
                return fx.links.filter(l => l.user_id === v[0] && l.provider === v[1]);
            }
            if (q.includes('FROM users u JOIN identity_links l')) {
                const user = fx.users.get(v[0] as string);
                const link = fx.links.find(l => l.user_id === v[0] && l.provider === v[1]);
                return user && link ? [{ email: user.email, password_hash: user.password_hash, role: user.role, created_user: link.created_user }] : [];
            }
            if (q.includes('FROM partner_identity_events')) {
                const row = fx.events.get(`${v[0]}|${v[1]}`);
                return row ? [row] : [];
            }
            throw new Error(`unexpected query: ${q}`);
        },
        $executeRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
            const q = sql(s);
            if (q.includes('INSERT INTO oauth_events')) {
                fx.audit.push({ event: v[0] as string, detail: JSON.parse(v[4] as string) });
            } else if (q.includes('INSERT INTO identity_links')) {
                fx.links.push({ user_id: v[0] as string, provider: v[1] as string, external_subject: v[2] as string, created_user: v[3] as boolean });
            } else if (q.includes('DELETE FROM identity_links')) {
                fx.links = fx.links.filter(l => !(l.provider === v[0] && l.external_subject === v[1]));
            } else if (q.includes('INSERT INTO partner_identity_events')) {
                const key = `${v[0]}|${v[1]}`;
                if (!fx.events.has(key)) fx.events.set(key, { completed_at: null, outcome: null });
            } else if (q.includes('UPDATE partner_identity_events')) {
                fx.events.set(`${v[1]}|${v[2]}`, { completed_at: new Date(), outcome: v[0] as string });
            } else {
                throw new Error(`unexpected statement: ${q}`);
            }
            return 1;
        },
    };
    client.$transaction = async (fn: (tx: unknown) => unknown) => fn(client);
    return { prisma: client };
});

// ── The stand-in SHOPRO ──────────────────────────────────────────────────────

interface IdpBehaviour { deny: boolean; refuseRefresh: boolean; audience: string | null; nonce: string | null; issuer: string | null }

const idp = {
    behaviour: {} as IdpBehaviour,
    codes: new Map<string, { challenge: string; redirectUri: string; nonce: string; sub: string }>(),
    refreshes: new Map<string, string>(),
    refreshCalls: 0,
    sub: 'shopro-member-1',
    key: undefined as unknown as KeyObject,
    kid: 'shopro-key-1',
};

function sign(claims: Record<string, unknown>, expiresIn = 300) {
    return jwt.sign(claims, idp.key, { algorithm: 'RS256', keyid: idp.kid, expiresIn });
}

function startIdp(): Promise<Server> {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    idp.key = privateKey;
    const publicJwk = { ...(privateKey as KeyObject).export({ format: 'jwk' }) } as Record<string, unknown>;
    for (const k of ['d', 'p', 'q', 'dp', 'dq', 'qi']) delete publicJwk[k];

    const server = createServer(async (req, res) => {
        const url = new URL(req.url!, fx.shoproBase);
        const issuer = `${fx.shoproBase}/realms/shopro`;
        const json = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

        if (url.pathname === '/realms/shopro/.well-known/openid-configuration') {
            return json(200, {
                issuer: idp.behaviour.issuer ?? issuer,
                authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
                token_endpoint:         `${issuer}/protocol/openid-connect/token`,
                jwks_uri:               `${issuer}/protocol/openid-connect/certs`,
                token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
            });
        }
        if (url.pathname === '/realms/shopro/protocol/openid-connect/certs') {
            return json(200, { keys: [{ ...publicJwk, kid: idp.kid, use: 'sig', alg: 'RS256' }] });
        }
        if (url.pathname === '/realms/shopro/protocol/openid-connect/auth') {
            const p = url.searchParams;
            const back = new URL(p.get('redirect_uri')!);
            back.searchParams.set('state', p.get('state')!);
            if (idp.behaviour.deny) {
                back.searchParams.set('error', 'access_denied');
            } else {
                const code = randomBytes(16).toString('hex');
                idp.codes.set(code, { challenge: p.get('code_challenge')!, redirectUri: p.get('redirect_uri')!, nonce: p.get('nonce')!, sub: idp.sub });
                back.searchParams.set('code', code);
            }
            res.writeHead(302, { Location: back.toString() });
            return res.end();
        }
        if (url.pathname === '/realms/shopro/protocol/openid-connect/token') {
            let raw = '';
            for await (const chunk of req) raw += chunk;
            const form = new URLSearchParams(raw);
            const [id, secret] = Buffer.from((req.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString().split(':').map(decodeURIComponent);
            if (id !== 'airanggo-web' || secret !== 'shopro-test-secret') return json(401, { error: 'invalid_client' });

            const tokensFor = (sub: string, nonce: string | null) => {
                const refresh = randomBytes(16).toString('hex');
                idp.refreshes.set(refresh, sub);
                return json(200, {
                    access_token: sign({ sub, iss: issuer, aud: 'account' }),
                    id_token: sign({
                        sub, iss: idp.behaviour.issuer ?? issuer,
                        aud: idp.behaviour.audience ?? 'airanggo-web', azp: idp.behaviour.audience ?? 'airanggo-web',
                        ...(nonce ? { nonce: idp.behaviour.nonce ?? nonce } : {}),
                    }),
                    refresh_token: refresh, expires_in: 300, token_type: 'Bearer',
                });
            };

            if (form.get('grant_type') === 'authorization_code') {
                const grant = idp.codes.get(form.get('code')!);
                idp.codes.delete(form.get('code')!);
                if (!grant) return json(400, { error: 'invalid_grant' });
                if (grant.redirectUri !== form.get('redirect_uri')) return json(400, { error: 'invalid_grant' });
                const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
                if (challenge !== grant.challenge) return json(400, { error: 'invalid_grant' });
                return tokensFor(grant.sub, grant.nonce);
            }
            if (form.get('grant_type') === 'refresh_token') {
                idp.refreshCalls++;
                const sub = idp.refreshes.get(form.get('refresh_token')!);
                idp.refreshes.delete(form.get('refresh_token')!);
                if (!sub || idp.behaviour.refuseRefresh) return json(400, { error: 'invalid_grant' });
                return tokensFor(sub, null);
            }
        }
        json(404, {});
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
        fx.shoproBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve(server);
    }));
}

// ── Our side ─────────────────────────────────────────────────────────────────

let idpServer: Server;
let apiServer: Server;
let api = '';

beforeAll(async () => {
    process.env.BRAND_NAME = 'AirangGo';
    idpServer = await startIdp();
    const { default: shopro } = await import('@/routes/shopro.route');
    const { authenticate } = await import('@/middleware/auth.middleware');
    const app = express();
    app.use(cookieParser());
    app.use(express.json());
    app.use('/api/v2/auth/shopro', shopro);
    app.get('/api/v2/auth/me', authenticate, (req, res) => res.json({ user: req.user }));
    app.post('/api/v2/test/password-session', async (req, res) => {
        const { sessionTokens } = await import('@/lib/auth/staffSessions');
        const user = fx.users.get(req.body.userId)!;
        res.json({ token: sessionTokens(user).accessToken });
    });
    app.use(((err, _q, res, _n) => res.status(err.statusCode ?? err.status ?? 500).json({ error: err.code ?? err.message })) as express.ErrorRequestHandler);
    await new Promise<void>(r => { apiServer = app.listen(0, '127.0.0.1', r); });
    api = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}/api/v2`;
});

afterAll(async () => {
    await new Promise(r => apiServer.close(r));
    await new Promise(r => idpServer.close(r));
});

beforeEach(async () => {
    idp.behaviour = { deny: false, refuseRefresh: false, audience: null, nonce: null, issuer: null };
    idp.refreshCalls = 0;
    idp.sub = `shopro-member-${randomBytes(4).toString('hex')}`;
    fx.mail.length = 0;
    fx.brand = 'AirangGo';
    process.env.BRAND_NAME = 'AirangGo';
    const { resetShoproCache } = await import('@/lib/auth/shopro');
    resetShoproCache();
});

/** A cookie jar of one browser. */
class Browser {
    cookies = new Map<string, string>();
    header() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
    take(res: Response) {
        for (const line of res.headers.getSetCookie()) {
            const [pair] = line.split(';');
            const i = pair.indexOf('=');
            const name = pair.slice(0, i), value = pair.slice(i + 1);
            if (!value || /Expires=Thu, 01 Jan 1970/.test(line)) this.cookies.delete(name); else this.cookies.set(name, value);
        }
    }
    async get(url: string) {
        const res = await fetch(url, { redirect: 'manual', headers: { cookie: this.header(), host: 'airanggo.com' } });
        this.take(res);
        return res;
    }
    async post(url: string, body: unknown, bearer?: string) {
        const res = await fetch(url, {
            method: 'POST',
            headers: { cookie: this.header(), 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
            body: JSON.stringify(body),
        });
        this.take(res);
        return res;
    }
    session() { return this.cookies.get('access_token'); }
}

/** Start at our start route, follow SHOPRO, and land back at the callback (rewritten to this test server). */
async function signInAtShopro(browser: Browser, returnTo = '/hotels') {
    const start = await browser.get(`${api}/auth/shopro/start?returnTo=${encodeURIComponent(returnTo)}`);
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get('location')!);
    expect(authorize.searchParams.get('scope')).toBe('openid');
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize.searchParams.get('redirect_uri')).toBe('https://airanggo.com/api/v2/auth/shopro/callback');

    const atShopro = await fetch(authorize, { redirect: 'manual' });
    const callback = new URL(atShopro.headers.get('location')!);
    // The registered callback is airanggo.com's; this test's API answers it on a local port.
    return browser.get(`${api}/auth/shopro/callback${callback.search}`);
}

async function signedInUser(browser: Browser) {
    const res = await fetch(`${api}/auth/me`, { headers: { cookie: browser.header() } });
    return { status: res.status, body: await res.json() as { user?: { sub: string; sso?: string } } };
}

/** A SHOPRO member's first visit: AirangGo opens signed in, at the page asked for, with nothing to fill in. */
async function firstVisit(browser: Browser, returnTo = '/hotels') {
    const back = await signInAtShopro(browser, returnTo);
    expect(back.headers.get('location')).toBe(`https://airanggo.com${returnTo}`);
    return back;
}

/** "Connect SHOPRO" pressed in account settings, signed in to `userId`. */
async function connect(browser: Browser, userId: string) {
    const { token } = await (await browser.post(`${api}/test/password-session`, { userId })).json() as { token: string };
    browser.cookies.set('access_token', token);
    const start = await browser.get(`${api}/auth/shopro/start?connect=1&returnTo=${encodeURIComponent('/account')}`);
    if (start.status !== 302 || !start.headers.get('location')!.startsWith(fx.shoproBase)) return start;
    const atShopro = await fetch(new URL(start.headers.get('location')!), { redirect: 'manual' });
    return browser.get(`${api}/auth/shopro/callback${new URL(atShopro.headers.get('location')!).search}`);
}

describe('SHOPRO sign-in', () => {
    it('first visit: SHOPRO signs in, and AirangGo opens signed in to a new account with no email or form', async () => {
        const browser = new Browser();
        await firstVisit(browser, '/flights');

        const me = await signedInUser(browser);
        expect(me.status).toBe(200);
        expect(me.body.user?.sso).toBeTruthy();
        const userId = me.body.user!.sub;
        expect(fx.links.find(l => l.external_subject === idp.sub)).toMatchObject({ user_id: userId, created_user: true, provider: `${fx.shoproBase}/realms/shopro` });
        // The account holds a reserved placeholder, never an address anyone could receive.
        expect(fx.users.get(userId)?.email).toBe(`partner+${userId}@no-email.invalid`);
        expect(fx.mail).toEqual([]);
        expect(fx.audit.some(a => a.event === 'shopro_linked' && a.detail.created_user === true)).toBe(true);
    });

    it('repeat sign-in: a SHOPRO member goes straight back to the same account', async () => {
        const first = new Browser();
        await firstVisit(first);
        const accountId = (await signedInUser(first)).body.user!.sub;

        const again = new Browser();
        await firstVisit(again, '/trips');
        expect((await signedInUser(again)).body.user!.sub).toBe(accountId);
        expect(fx.links.filter(l => l.external_subject === idp.sub)).toHaveLength(1);
    });

    it('connects SHOPRO to an AirangGo account the person signed in to, and keeps their own session', async () => {
        const existing = { id: crypto.randomUUID(), email: 'already@example.com', role: 'user', banned_at: null, password_hash: 'x', first_name: 'Ji' };
        fx.users.set(existing.id, existing);
        const browser = new Browser();
        const back = await connect(browser, existing.id);
        expect(back.headers.get('location')).toBe('https://airanggo.com/account?shopro=connected');
        expect(fx.links.find(l => l.external_subject === idp.sub)).toMatchObject({ user_id: existing.id, created_user: false });
        // Still the password session they signed in with, not one that hangs on SHOPRO's.
        expect((await signedInUser(browser)).body.user).toMatchObject({ sub: existing.id });
        expect((await signedInUser(browser)).body.user?.sso).toBeUndefined();

        // The Travel button now opens that account.
        const travel = new Browser();
        await firstVisit(travel);
        expect((await signedInUser(travel)).body.user!.sub).toBe(existing.id);
    });

    it('will not move SHOPRO off an account someone signs in to on their own, and says so in account settings', async () => {
        const first = { id: crypto.randomUUID(), email: 'first@example.com', role: 'user', banned_at: null, password_hash: 'x', first_name: null };
        const second = { id: crypto.randomUUID(), email: 'second@example.com', role: 'user', banned_at: null, password_hash: 'x', first_name: null };
        fx.users.set(first.id, first);
        fx.users.set(second.id, second);
        await connect(new Browser(), first.id);
        const back = new URL((await connect(new Browser(), second.id)).headers.get('location')!);
        expect(back.pathname).toBe('/account');
        expect(back.searchParams.get('error')).toBe('shopro_linked_elsewhere');
        expect(fx.links.filter(l => l.external_subject === idp.sub)).toEqual([expect.objectContaining({ user_id: first.id })]);
    });

    it('asks a signed-out person to sign in before connecting', async () => {
        const browser = new Browser();
        const start = await browser.get(`${api}/auth/shopro/start?connect=1`);
        expect(new URL(start.headers.get('location')!).searchParams.get('error')).toBe('shopro_connect_signed_out');
    });

    it('refuses staff accounts', async () => {
        const staff = { id: crypto.randomUUID(), email: 'agent@example.com', role: 'support_agent', banned_at: null, password_hash: 'x', first_name: null };
        fx.users.set(staff.id, staff);
        // A staff session cannot reach the connect button (it carries MFA), so the check is the service's.
        const { completeCallback } = await import('@/services/shopro.service');
        const identity = { issuer: `${fx.shoproBase}/realms/shopro`, subject: idp.sub, expires: Math.floor(Date.now() / 1000) + 300 };
        await expect(completeCallback(identity, {}, { linkTo: staff.id })).rejects.toMatchObject({ code: 'staff_account' });
        expect(fx.links.some(l => l.user_id === staff.id)).toBe(false);
    });
});

describe('SHOPRO sign-in failures issue no session', () => {
    const errorOf = (res: Response) => new URL(res.headers.get('location')!).searchParams.get('error');

    it('consent denied', async () => {
        idp.behaviour.deny = true;
        const browser = new Browser();
        const back = await signInAtShopro(browser);
        expect(errorOf(back)).toBe('shopro_denied');
        expect(new URL(back.headers.get('location')!).searchParams.get('ref')).toMatch(/^[0-9a-f]{12}$/);
        expect(browser.session()).toBeUndefined();
        expect(fx.audit.at(-1)).toMatchObject({ event: 'shopro_refuse', detail: { category: 'denied' } });
    });

    it('a callback for a sign-in this browser did not start', async () => {
        const started = new Browser();
        const start = await started.get(`${api}/auth/shopro/start`);
        const atShopro = await fetch(start.headers.get('location')!, { redirect: 'manual' });
        const stranger = new Browser();
        const back = await stranger.get(`${api}/auth/shopro/callback${new URL(atShopro.headers.get('location')!).search}`);
        expect(errorOf(back)).toBe('shopro_state');
        expect(stranger.session()).toBeUndefined();
    });

    it('an expired or already used code', async () => {
        const browser = new Browser();
        const start = await browser.get(`${api}/auth/shopro/start`);
        const atShopro = await fetch(start.headers.get('location')!, { redirect: 'manual' });
        const search = new URL(atShopro.headers.get('location')!).search;
        idp.codes.clear();
        const back = await browser.get(`${api}/auth/shopro/callback${search}`);
        expect(errorOf(back)).toBe('shopro_expired');
        expect(browser.session()).toBeUndefined();
    });

    it('an ID token for another client (environment mismatch)', async () => {
        idp.behaviour.audience = 'some-other-client';
        const back = await signInAtShopro(new Browser());
        expect(errorOf(back)).toBe('shopro_config');
    });

    it('an ID token whose nonce is not this sign-in\'s', async () => {
        idp.behaviour.nonce = 'replayed-nonce';
        const back = await signInAtShopro(new Browser());
        expect(errorOf(back)).toBe('shopro_invalid');
    });

    it('a discovery document naming another issuer (QA answering for production)', async () => {
        idp.behaviour.issuer = 'https://auth.qa.example/realms/shopro';
        const back = await (new Browser()).get(`${api}/auth/shopro/start`);
        expect(errorOf(back)).toBe('shopro_config');
    });
});

describe('revalidation with SHOPRO', () => {
    async function ageSession(browser: Browser, seconds: number) {
        const sso = (await signedInUser(browser)).body.user!.sso!;
        const record = JSON.parse(fx.store.get(`shopro:session:${sso}`)!);
        record.validatedAt -= seconds;
        fx.store.set(`shopro:session:${sso}`, JSON.stringify(record));
    }

    it('does not ask SHOPRO again within five minutes', async () => {
        const browser = new Browser();
        await firstVisit(browser);
        await ageSession(browser, 120);
        expect((await signedInUser(browser)).status).toBe(200);
        expect(idp.refreshCalls).toBe(0);
    });

    it('asks SHOPRO five minutes after the last check, and carries on when SHOPRO agrees', async () => {
        const browser = new Browser();
        await firstVisit(browser);
        await ageSession(browser, 301);
        expect((await signedInUser(browser)).status).toBe(200);
        expect(idp.refreshCalls).toBe(1);
        expect((await signedInUser(browser)).status).toBe(200);
        expect(idp.refreshCalls).toBe(1);
    });

    it('ends our session when SHOPRO refuses', async () => {
        const browser = new Browser();
        await firstVisit(browser);
        await ageSession(browser, 301);
        idp.behaviour.refuseRefresh = true;
        expect((await signedInUser(browser)).status).toBe(401);
        expect(fx.audit.at(-1)).toMatchObject({ event: 'shopro_session_ended', detail: { category: 'expired' } });
        idp.behaviour.refuseRefresh = false;
        expect((await signedInUser(browser)).status).toBe(401);
    });
});

describe('withdrawal events', () => {
    const issuer = () => `${fx.shoproBase}/realms/shopro`;
    const event = (sub: string, jti = randomBytes(8).toString('hex'), aud = 'airanggo-web') => sign({
        iss: issuer(), aud, jti, iat: Math.floor(Date.now() / 1000),
        events: { 'https://shopro.co.kr/events/account-withdrawn': { subject: { sub } } },
    });
    const send = (token: string) => fetch(`${api}/auth/shopro/withdrawal`, {
        method: 'POST', headers: { 'content-type': 'application/secevent+jwt' }, body: token,
    });

    it('clears an account SHOPRO made, ends its sessions, and keeps the account row for its bookings', async () => {
        const browser = new Browser();
        await firstVisit(browser);
        const userId = (await signedInUser(browser)).body.user!.sub;
        const records = [...(fx.sets.get(`shopro:user-sessions:${userId}`) ?? [])];
        expect(records.length).toBeGreaterThan(0);

        const jti = 'withdraw-1';
        const res = await send(event(idp.sub, jti));
        // SHOPRO marks the request completed only on this answer.
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ eventId: jti, status: 'completed' });
        expect(fx.users.get(userId)?.email).toBe(`withdrawn+${userId}@withdrawn.invalid`);
        expect(fx.links.some(l => l.user_id === userId)).toBe(false);
        expect((await signedInUser(browser)).status).toBe(401);
        // Every SHOPRO session record goes, and the refresh token each held with it.
        for (const id of records) expect(fx.store.has(`shopro:session:${id}`)).toBe(false);
        expect(fx.sets.has(`shopro:user-sessions:${userId}`)).toBe(false);

        // A resend gets the same answer and changes nothing.
        const again = await send(event(idp.sub, jti));
        expect(again.status).toBe(200);
        expect(await again.json()).toEqual({ eventId: jti, status: 'completed' });
        expect(fx.audit.filter(a => a.event === 'shopro_withdrawal')).toHaveLength(1);
    });

    it('only unlinks an account the person had before linking', async () => {
        const existing = { id: crypto.randomUUID(), email: 'keeps@example.com', role: 'user', banned_at: null, password_hash: 'x', first_name: 'Min' };
        fx.users.set(existing.id, existing);
        await connect(new Browser(), existing.id);
        const res = await send(event(idp.sub, 'withdraw-2'));
        expect(await res.json()).toEqual({ eventId: 'withdraw-2', status: 'completed' });
        expect(fx.audit.find(a => a.event === 'shopro_withdrawal' && a.detail.event_id === 'withdraw-2')?.detail.outcome).toBe('unlinked');
        expect(fx.users.get(existing.id)).toMatchObject({ email: 'keeps@example.com', first_name: 'Min' });
    });

    it('refuses an event signed by anyone but SHOPRO, or addressed to another client', async () => {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const forged = jwt.sign({ iss: issuer(), aud: 'airanggo-web', jti: 'x', sub: idp.sub }, privateKey, { algorithm: 'RS256', keyid: idp.kid });
        expect((await send(forged)).status).toBe(400);
        expect((await send(event(idp.sub, 'y', 'someone-else'))).status).toBe(400);
        expect((await send('not a token')).status).toBe(400);
    });
});

describe('AirangGo only', () => {
    it('answers 404 on every route when this process serves CheapestGo', async () => {
        process.env.BRAND_NAME = 'CheapestGo';
        for (const path of ['start', 'callback']) {
            expect((await fetch(`${api}/auth/shopro/${path}`, { redirect: 'manual' })).status).toBe(404);
        }
        expect((await fetch(`${api}/auth/shopro/withdrawal`, { method: 'POST' })).status).toBe(404);
    });

    it('does not honour a SHOPRO session on a CheapestGo process', async () => {
        const browser = new Browser();
        await firstVisit(browser);
        process.env.BRAND_NAME = 'CheapestGo';
        expect((await signedInUser(browser)).status).toBe(401);
    });

    it('still serves AirangGo when the container was started under its old name', async () => {
        process.env.BRAND_NAME = 'GeomeeGo';
        expect((await fetch(`${api}/auth/shopro/start`, { redirect: 'manual' })).status).toBe(302);
    });
});
