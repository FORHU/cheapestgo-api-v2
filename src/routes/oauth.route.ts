/**
 * The OpenID Connect provider: the endpoints a partner calls, which are the endpoints Google
 * exposes to us today.
 *
 * ## The direction, because it is easy to get backwards
 *
 * For Google sign-in we are the *client*: we own `/auth/google/callback` and Google owns
 * authorize/token/userinfo. Here the roles move one seat over — **we are the provider**, we
 * own authorize/token/userinfo, and the partner owns the callback. We never build a callback
 * for a partner; we build the thing their callback comes back from.
 *
 * ## Error handling does not follow the house style, deliberately
 *
 * Most routes here throw `AppError` and let the error middleware answer JSON. OAuth cannot:
 * RFC 6749 §4.1.2.1 says an error at `/authorize` is delivered by *redirecting* to the
 * client with `?error=`, and §5.2 says the token endpoint answers a specific JSON body with
 * specific codes. A partner's client library reads those; it does not read ours.
 *
 * The one exception is the rule that makes the rest safe: **an invalid `client_id` or
 * `redirect_uri` is answered in the browser and never redirected.** Redirecting an error to
 * an unverified address is the delivery mechanism the check exists to prevent.
 */

import { Router, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'crypto';
import { config } from '@/config';
import { redis } from '@/lib/redis';
import { authRateLimit } from '@/middleware/rate-limit.middleware';
import { readSessionToken } from '@/lib/auth/cookie';
import { isStaffRole } from '@/lib/auth/roles';
import { isRevoked } from '@/lib/auth/sessionRevocation';
import { verifyPkce, isUsableChallenge, PKCE_METHOD } from '@/lib/auth/pkce';
import { oidcConfigured, publicJwks, signIdToken, verifyAccessToken } from '@/lib/auth/oidcKeys';
import {
    findClient, redirectUriAllowed, clientSecretValid, grantableScopes, recordOAuthEvent,
    type OAuthClient,
} from '@/lib/auth/oauthClients';
import {
    issueCode, redeemCode, hasConsent, grantConsent, loadSubject, claimsFor, CODE_TTL_SECONDS,
} from '@/services/oauth.service';
import type { JwtPayload } from '@/types';
import { shoproSessionActive } from '@/services/shopro.service';

const router = Router();

const ACCESS_TTL_SECONDS  = 3600;            // 1 hour
const REFRESH_TTL_SECONDS = 30 * 24 * 3600;  // 30 days

const refreshKey = (token: string) => `oidc:refresh:${token}`;

/** Where this request's issuer is. Follows the host, so each brand issues under its own name. */
function issuer(req: Request): string {
    return config.OIDC_ISSUER || `${req.protocol}://${req.get('host')}/api/v2`;
}

/** For an attribute value: the reload target holds the partner's query string. */
function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Re-request `url` from a page of our own, so the browser treats the request as same-site.
 *
 * A meta refresh rather than a script, so helmet's script policy has nothing to block, with a
 * link for the rare browser that has refresh turned off. Never cached: the query holds the
 * partner's one-time state and PKCE challenge.
 */
function sameSiteReload(res: Response, url: string) {
    const target = escapeHtml(url);
    res.set('Cache-Control', 'no-store');
    return res.status(200).type('html').send(
        '<!doctype html><html><head><meta charset="utf-8">'
        + '<meta name="robots" content="noindex">'
        + `<meta http-equiv="refresh" content="0;url=${target}">`
        + '<title>Continue</title></head>'
        + `<body><a href="${target}">Continue</a></body></html>`,
    );
}

/** RFC 6749 §5.2 error body. */
function tokenError(res: Response, status: number, error: string, description: string) {
    return res.status(status).json({ error, error_description: description });
}

/** RFC 6749 §4.1.2.1 error redirect — only ever to an address already validated. */
function authorizeError(res: Response, redirectUri: string, state: unknown, error: string, description: string) {
    const url = new URL(redirectUri);
    url.searchParams.set('error', error);
    url.searchParams.set('error_description', description);
    if (typeof state === 'string' && state) url.searchParams.set('state', state);
    return res.redirect(url.toString());
}

/**
 * The signed-in user on this request, or null.
 *
 * Deliberately not the `authenticate` middleware: that answers 401 for an anonymous caller,
 * and an anonymous caller here is the ordinary case — it means "send them to log in", not
 * "reject them".
 */
async function currentUser(req: Request): Promise<JwtPayload | null> {
    const token = readSessionToken(req);
    if (!token) return null;

    try {
        const payload = jwt.verify(token, config.JWT_SECRET) as JwtPayload;
        if (await isRevoked(payload)) return null;
        // A session SHOPRO sign-in opened is only good while SHOPRO still stands behind it.
        if (payload.sso && !await shoproSessionActive(payload)) return null;
        return payload;
    } catch {
        return null;
    }
}

// ── Discovery ────────────────────────────────────────────────────────────────

router.get('/.well-known/openid-configuration', (req: Request, res: Response) => {
    if (!oidcConfigured()) return res.status(404).json({ error: 'not_found' });

    const base = issuer(req);
    res.json({
        issuer:  base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint:         `${base}/oauth/token`,
        userinfo_endpoint:      `${base}/oauth/userinfo`,
        revocation_endpoint:    `${base}/oauth/revoke`,
        jwks_uri:               `${base}/.well-known/jwks.json`,
        scopes_supported:                   ['openid', 'email', 'profile'],
        response_types_supported:           ['code'],
        grant_types_supported:              ['authorization_code', 'refresh_token'],
        subject_types_supported:            ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        // Advertised without `plain`, so a conforming client never offers it.
        code_challenge_methods_supported:   [PKCE_METHOD],
        claims_supported: ['sub', 'email', 'email_verified', 'name', 'picture', 'auth_time'],
    });
});

router.get('/.well-known/jwks.json', (_req: Request, res: Response) => {
    if (!oidcConfigured()) return res.status(404).json({ error: 'not_found' });
    // Public by definition, and stable, so it is worth caching at the partner's end.
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(publicJwks());
});

// ── Authorize ────────────────────────────────────────────────────────────────

router.get('/oauth/authorize', async (req: Request, res: Response) => {
    if (!oidcConfigured()) return res.status(404).json({ error: 'not_found' });

    const { client_id, redirect_uri, response_type, scope, state, nonce,
            code_challenge, code_challenge_method, prompt } = req.query;

    const client = await findClient(client_id);

    // Answered here, in the browser. Both of these mean we cannot trust the address we were
    // asked to send the answer to, so there is nowhere safe to redirect an error.
    if (!client) {
        await recordOAuthEvent({ event: 'refuse', clientId: String(client_id ?? ''), ip: req.ip, detail: { reason: 'unknown_client' } });
        return res.status(400).json({ error: 'invalid_client', error_description: 'Unknown or inactive client.' });
    }
    if (!redirectUriAllowed(client, redirect_uri)) {
        await recordOAuthEvent({ event: 'refuse', clientId: client.client_id, ip: req.ip, detail: { reason: 'redirect_uri_mismatch', offered: String(redirect_uri ?? '') } });
        return res.status(400).json({
            error: 'invalid_request',
            error_description: 'redirect_uri does not exactly match a registered URI for this client.',
        });
    }

    // Past this line the address is verified, so errors go back to the client as the spec says.
    if (response_type !== 'code') {
        return authorizeError(res, redirect_uri, state, 'unsupported_response_type', 'Only the authorization code flow is supported.');
    }
    if (!isUsableChallenge(code_challenge, code_challenge_method)) {
        return authorizeError(res, redirect_uri, state, 'invalid_request', 'A base64url S256 code_challenge is required; plain is not supported.');
    }

    const scopes = grantableScopes(client, scope);
    const user = await currentUser(req);
    const here = `${issuer(req)}/oauth/authorize?${new URLSearchParams(req.query as Record<string, string>).toString()}`;

    // Arrived from the partner's site with no session cookie at all: load this same address
    // once more from our own page before deciding the visitor is signed out. Password sign-in
    // sets the session `SameSite=Strict`, and a browser withholds a Strict cookie from a
    // navigation another site started, so a customer signed in with email and password looked
    // signed out here and was sent to log in again (SHOPRO QA, 2026-12-23). A navigation our
    // own page starts is same-site, so the second request carries the cookie, and the cookie
    // keeps its Strict protection everywhere else. The second request is `same-origin`, so this
    // happens at most once; a browser that sends no Sec-Fetch-Site falls through as before.
    if (!user && prompt !== 'login' && !readSessionToken(req) && req.get('sec-fetch-site') === 'cross-site') {
        return sameSiteReload(res, here);
    }

    // No session, or the partner demanded a fresh one. Hand off to the storefront login and
    // come back: `returnTo` is this very URL, so the flow resumes where it left off.
    if (!user || prompt === 'login') {
        const login = new URL('/login', config.SITE_URL);
        login.searchParams.set('returnTo', here);
        return res.redirect(login.toString());
    }

    const subject = await loadSubject(user.sub);
    if (!subject) {
        return authorizeError(res, redirect_uri, state, 'access_denied', 'No such account.');
    }

    // A back-office account must not become a partner identity. Staff sign-in carries an MFA
    // step that answers 202 and has no meaning inside a redirect, and the blast radius of a
    // partner holding a staff session is the whole admin surface.
    if (isStaffRole(subject.role)) {
        await recordOAuthEvent({ event: 'refuse', clientId: client.client_id, userId: subject.id, ip: req.ip, detail: { reason: 'staff_role' } });
        return authorizeError(res, redirect_uri, state, 'access_denied', 'Staff accounts cannot be used to sign in to partner sites.');
    }
    if (subject.banned_at) {
        await recordOAuthEvent({ event: 'refuse', clientId: client.client_id, userId: subject.id, ip: req.ip, detail: { reason: 'banned' } });
        return authorizeError(res, redirect_uri, state, 'access_denied', 'This account cannot sign in.');
    }

    // First time with this partner: ask. The absence of a consent row is the whole mechanism,
    // so there is no flag to get out of step with it.
    if (!await hasConsent(subject.id, client.client_id)) {
        const consent = new URL('/oauth/consent', config.SITE_URL);
        consent.searchParams.set('client_id', client.client_id);
        consent.searchParams.set('client_name', client.name);
        consent.searchParams.set('scope', scopes.join(' '));
        consent.searchParams.set('returnTo', `${issuer(req)}/oauth/authorize?${new URLSearchParams(req.query as Record<string, string>).toString()}`);
        return res.redirect(consent.toString());
    }

    const code = await issueCode({
        clientId:      client.client_id,
        userId:        subject.id,
        redirectUri:   redirect_uri,
        scopes,
        codeChallenge: code_challenge,
        nonce:         typeof nonce === 'string' ? nonce : undefined,
        authTime:      Math.floor(Date.now() / 1000),
    });

    await recordOAuthEvent({ event: 'authorize', clientId: client.client_id, userId: subject.id, ip: req.ip, detail: { scopes } });

    const back = new URL(redirect_uri);
    back.searchParams.set('code', code);
    if (typeof state === 'string' && state) back.searchParams.set('state', state);
    return res.redirect(back.toString());
});

/**
 * Record consent and resume.
 *
 * Called by the consent page with the session cookie attached, so the person approving is
 * provably the person signed in — the page cannot grant on someone else's behalf.
 */
router.post('/oauth/consent', authRateLimit, async (req: Request, res: Response) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: 'AUTH_REQUIRED' });

    const client = await findClient(req.body?.client_id);
    if (!client) return res.status(400).json({ error: 'invalid_client' });

    const scopes = grantableScopes(client, req.body?.scope);
    await grantConsent(user.sub, client.client_id, scopes);
    await recordOAuthEvent({ event: 'consent', clientId: client.client_id, userId: user.sub, ip: req.ip, detail: { scopes } });

    res.json({ success: true });
});

// ── Token ────────────────────────────────────────────────────────────────────

/** `client_secret_post` or HTTP Basic, both of which RFC 6749 §2.3.1 allows. */
function clientCredentials(req: Request): { id?: string; secret?: string } {
    const header = req.headers.authorization;
    if (header?.startsWith('Basic ')) {
        const [id, secret] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');
        return { id, secret };
    }
    return { id: req.body?.client_id, secret: req.body?.client_secret };
}

router.post('/oauth/token', authRateLimit, async (req: Request, res: Response) => {
    if (!oidcConfigured()) return res.status(404).json({ error: 'not_found' });

    const { id, secret } = clientCredentials(req);
    const client = await findClient(id);
    if (!client || !await clientSecretValid(client, secret)) {
        return tokenError(res, 401, 'invalid_client', 'Client authentication failed.');
    }

    const grant = req.body?.grant_type;
    if (grant === 'authorization_code')  return authorizationCodeGrant(req, res, client);
    if (grant === 'refresh_token')       return refreshTokenGrant(req, res, client);

    return tokenError(res, 400, 'unsupported_grant_type', 'Only authorization_code and refresh_token are supported.');
});

async function authorizationCodeGrant(req: Request, res: Response, client: OAuthClient) {
    // Atomically consumed: a second attempt with the same code finds nothing, whatever the
    // timing, because this call deleted it.
    const payload = await redeemCode(req.body?.code);
    if (!payload) {
        await recordOAuthEvent({ event: 'refuse', clientId: client.client_id, ip: req.ip, detail: { reason: 'code_invalid_or_replayed' } });
        return tokenError(res, 400, 'invalid_grant', `Authorization code is invalid, already used, or older than ${CODE_TTL_SECONDS} seconds.`);
    }

    // The code was issued to a different client. Redeeming it here would hand one partner a
    // session minted for another.
    if (payload.clientId !== client.client_id) {
        return tokenError(res, 400, 'invalid_grant', 'This code was not issued to this client.');
    }

    // RFC 6749 §4.1.3: the redirect_uri must match the one the code was issued against.
    if (req.body?.redirect_uri !== payload.redirectUri) {
        return tokenError(res, 400, 'invalid_grant', 'redirect_uri does not match the one used at authorization.');
    }

    if (!verifyPkce(req.body?.code_verifier, payload.codeChallenge, PKCE_METHOD)) {
        await recordOAuthEvent({ event: 'refuse', clientId: client.client_id, userId: payload.userId, ip: req.ip, detail: { reason: 'pkce_failed' } });
        return tokenError(res, 400, 'invalid_grant', 'code_verifier does not match the code_challenge.');
    }

    const user = await loadSubject(payload.userId);
    if (!user || user.banned_at || isStaffRole(user.role)) {
        return tokenError(res, 400, 'invalid_grant', 'This account can no longer sign in.');
    }

    await recordOAuthEvent({ event: 'token', clientId: client.client_id, userId: user.id, ip: req.ip, detail: { grant: 'authorization_code' } });

    return res.json(await issueTokens(client, payload.userId, payload.scopes, {
        nonce: payload.nonce, authTime: payload.authTime,
    }));
}

async function refreshTokenGrant(req: Request, res: Response, client: OAuthClient) {
    const token = req.body?.refresh_token;
    if (typeof token !== 'string' || !token) {
        return tokenError(res, 400, 'invalid_request', 'refresh_token is required.');
    }

    const raw = await redis.get(refreshKey(token));
    if (!raw) return tokenError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired.');

    const stored = JSON.parse(raw) as { userId: string; clientId: string; scopes: string[] };
    if (stored.clientId !== client.client_id) {
        return tokenError(res, 400, 'invalid_grant', 'This refresh token was not issued to this client.');
    }

    const user = await loadSubject(stored.userId);
    if (!user || user.banned_at || isStaffRole(user.role)) {
        await redis.del(refreshKey(token));
        return tokenError(res, 400, 'invalid_grant', 'This account can no longer sign in.');
    }

    // Rotated: the presented token is destroyed and a new one issued. A refresh token that
    // leaked is then usable at most once, and the legitimate holder's next refresh fails
    // loudly instead of the theft going unnoticed.
    await redis.del(refreshKey(token));

    await recordOAuthEvent({ event: 'token', clientId: client.client_id, userId: user.id, ip: req.ip, detail: { grant: 'refresh_token' } });

    return res.json(await issueTokens(client, stored.userId, stored.scopes, {}));
}

async function issueTokens(
    client: OAuthClient,
    userId: string,
    scopes: string[],
    extra: { nonce?: string; authTime?: number },
) {
    const user = await loadSubject(userId);
    if (!user) throw new Error('subject vanished between checks');

    const idToken = signIdToken({
        ...claimsFor(user, scopes),
        sub: user.id,
        aud: client.client_id,
        ...(extra.nonce     ? { nonce: extra.nonce } : {}),
        ...(extra.authTime  ? { auth_time: extra.authTime } : {}),
    }, ACCESS_TTL_SECONDS);

    // The access token is signed with the same key, and carries `scope` — so `/userinfo` can
    // verify it without a database round trip and still honour what was granted.
    const accessToken = signIdToken({
        sub: user.id,
        aud: client.client_id,
        scope: scopes.join(' '),
    } as never, ACCESS_TTL_SECONDS);

    const refreshToken = randomBytes(32).toString('base64url');
    await redis.set(
        refreshKey(refreshToken),
        JSON.stringify({ userId, clientId: client.client_id, scopes }),
        'EX', REFRESH_TTL_SECONDS,
    );

    return {
        access_token:  accessToken,
        id_token:      idToken,
        refresh_token: refreshToken,
        token_type:    'Bearer',
        expires_in:    ACCESS_TTL_SECONDS,
        scope:         scopes.join(' '),
    };
}

// ── Userinfo and revocation ──────────────────────────────────────────────────

router.get('/oauth/userinfo', async (req: Request, res: Response) => {
    if (!oidcConfigured()) return res.status(404).json({ error: 'not_found' });

    const bearer = req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : null;

    // RFC 6750 §3: a protected resource signals how to authenticate when nothing was offered.
    if (!bearer) {
        res.set('WWW-Authenticate', 'Bearer');
        return res.status(401).json({ error: 'invalid_token', error_description: 'A bearer access token is required.' });
    }

    let claims: jwt.JwtPayload;
    try {
        claims = verifyAccessToken(bearer);
    } catch {
        return res.status(401).json({ error: 'invalid_token', error_description: 'The access token is invalid or expired.' });
    }

    const user = await loadSubject(String(claims.sub));
    if (!user || user.banned_at) {
        return res.status(401).json({ error: 'invalid_token', error_description: 'This account can no longer sign in.' });
    }

    const scopes = String(claims.scope ?? '').split(/\s+/).filter(Boolean);
    return res.json({ sub: user.id, ...claimsFor(user, scopes) });
});

router.post('/oauth/revoke', authRateLimit, async (req: Request, res: Response) => {
    const { id, secret } = clientCredentials(req);
    const client = await findClient(id);
    if (!client || !await clientSecretValid(client, secret)) {
        return tokenError(res, 401, 'invalid_client', 'Client authentication failed.');
    }

    const token = req.body?.token;
    if (typeof token === 'string' && token) await redis.del(refreshKey(token));

    await recordOAuthEvent({ event: 'revoke', clientId: client.client_id, ip: req.ip });

    // RFC 7009 §2.2: 200 whether or not the token existed, so a caller cannot probe for valid
    // tokens by watching the status code.
    return res.status(200).json({});
});

export default router;
