/**
 * SHOPRO's central sign-in, from the client's seat: AirangGo signing a person in through SHOPRO.
 *
 * ## The direction, because this repo now has both
 *
 * `routes/oauth.route.ts` makes us a *provider*: SHOPRO sends people to us. This file is the
 * opposite seat. SHOPRO runs the provider (a Keycloak realm at `SHOPRO_ISSUER`) and AirangGo is
 * a confidential client of it, the way it is a client of Google. Same protocol, roles swapped,
 * nothing shared between the two but the `identity_links` table.
 *
 * ## What SHOPRO's integration guide asks of the client, and where each lives
 *
 * - Authorization code + PKCE S256, scope `openid`, confidential client: `authorizeUrl`,
 *   `exchangeCode`.
 * - State, nonce and verifier bound to the browser: the sealed cookie in `routes/shopro.route.ts`.
 * - ID token checked for signature, issuer, audience, expiry, nonce and subject: `verifyIdToken`.
 * - Account found by partner-specific (iss, sub): `services/shopro.service.ts`.
 * - Revalidated at the earlier of token expiry and five minutes after the last check: `refresh`,
 *   driven by `shoproSessionActive` in the service.
 * - Signed account-withdrawal events: `verifySignedEvent`.
 *
 * ## AirangGo only
 *
 * `shoproEnabled()` is false unless all four settings are present **and** this process serves
 * AirangGo. The brand is read from `BRAND_NAME`, the same value that names its bookings, so a
 * CheapestGo container answers 404 on every route here even if the settings leak into its
 * environment.
 */

import { createPublicKey, type KeyObject } from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '@/config';
import { canonicalBrandName } from '@/lib/brand';

/** How long discovery and the key set are trusted before being fetched again. */
const METADATA_TTL_MS = 60 * 60 * 1000;
/** A token minted a little in the future by a fast clock is still SHOPRO's token. */
const CLOCK_TOLERANCE_SECONDS = 30;
const FETCH_TIMEOUT_MS = 8000;

/** Signature algorithms accepted from SHOPRO. Never `none`, never HS*: that would be a shared secret. */
const ALGORITHMS: jwt.Algorithm[] = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512'];

export interface ShoproSettings {
    issuer:       string;
    clientId:     string;
    clientSecret: string;
    redirectUri:  string;
}

export function shoproSettings(): ShoproSettings | null {
    const { SHOPRO_ISSUER, SHOPRO_CLIENT_ID, SHOPRO_CLIENT_SECRET, SHOPRO_REDIRECT_URI } = config;
    if (!SHOPRO_ISSUER || !SHOPRO_CLIENT_ID || !SHOPRO_CLIENT_SECRET || !SHOPRO_REDIRECT_URI) return null;
    return {
        issuer:       SHOPRO_ISSUER,
        clientId:     SHOPRO_CLIENT_ID,
        clientSecret: SHOPRO_CLIENT_SECRET,
        redirectUri:  SHOPRO_REDIRECT_URI,
    };
}

/** The brand this process serves, as bookings record it. */
export function servingBrand(): string {
    return canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);
}

/** Configured, and serving AirangGo. Everything SHOPRO-shaped is off otherwise. */
export function shoproEnabled(): boolean {
    return servingBrand() === 'AirangGo' && shoproSettings() !== null;
}

function settings(): ShoproSettings {
    const s = shoproSettings();
    if (!s) throw new ShoproError('config', 'SHOPRO sign-in is not configured.');
    return s;
}

/**
 * A failure, with the category the guide asks us to record. The category is what reaches the
 * person (`/login?error=shopro_<category>`) and the audit row; the message is for the log only.
 */
export type ShoproErrorCategory =
    | 'config'       // our settings disagree with SHOPRO's: wrong issuer, client or callback
    | 'denied'       // the person declined consent, or SHOPRO refused them
    | 'expired'      // the code was used, too old, or redeemed by someone else
    | 'invalid'      // a token failed one of its checks
    | 'unavailable'; // SHOPRO could not be reached, or answered nonsense

export class ShoproError extends Error {
    constructor(readonly category: ShoproErrorCategory, message: string, readonly detail: Record<string, unknown> = {}) {
        super(message);
        this.name = 'ShoproError';
    }
}

// ── Discovery and keys ───────────────────────────────────────────────────────

export interface ShoproMetadata {
    issuer:                 string;
    authorization_endpoint: string;
    token_endpoint:         string;
    jwks_uri:               string;
    userinfo_endpoint?:     string;
    end_session_endpoint?:  string;
    token_endpoint_auth_methods_supported?: string[];
}

let metadata: { value: ShoproMetadata; at: number } | undefined;
let jwks: { keys: Map<string, KeyObject>; unnamed: KeyObject[]; at: number } | undefined;

/** For tests: forget what was fetched, so the next call fetches again. */
export function resetShoproCache(): void {
    metadata = undefined;
    jwks = undefined;
}

async function getJson(url: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
        res = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch (err) {
        throw new ShoproError('unavailable', `SHOPRO unreachable at ${url}`, { cause: String(err) });
    }
    const text = await res.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* left null, judged by the caller */ }
    return { status: res.status, body };
}

/**
 * SHOPRO's discovery document, checked against our own setting.
 *
 * The `issuer` it states must equal `SHOPRO_ISSUER` exactly (OpenID Connect Discovery §4.3).
 * A document that names another issuer is the QA realm answering for production, or something
 * pretending to be SHOPRO, and either way nothing it points to is trusted.
 */
export async function discover(): Promise<ShoproMetadata> {
    if (metadata && Date.now() - metadata.at < METADATA_TTL_MS) return metadata.value;

    const { issuer } = settings();
    const { status, body } = await getJson(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
    const doc = body as Partial<ShoproMetadata> | null;
    if (status !== 200 || !doc || typeof doc !== 'object') {
        throw new ShoproError('unavailable', 'SHOPRO discovery did not answer with a document.', { status });
    }
    if (doc.issuer !== issuer) {
        throw new ShoproError('config', 'SHOPRO discovery names a different issuer.', { expected: issuer, got: doc.issuer });
    }
    for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
        if (typeof doc[field] !== 'string' || !/^https?:\/\//.test(doc[field] as string)) {
            throw new ShoproError('unavailable', `SHOPRO discovery is missing ${field}.`);
        }
    }

    metadata = { value: doc as ShoproMetadata, at: Date.now() };
    return metadata.value;
}

async function loadKeys(force = false) {
    if (!force && jwks && Date.now() - jwks.at < METADATA_TTL_MS) return jwks;

    const { jwks_uri } = await discover();
    const { status, body } = await getJson(jwks_uri);
    const list = (body as { keys?: unknown[] } | null)?.keys;
    if (status !== 200 || !Array.isArray(list)) {
        throw new ShoproError('unavailable', 'SHOPRO key set did not answer.', { status });
    }

    const keys = new Map<string, KeyObject>();
    const unnamed: KeyObject[] = [];
    for (const jwk of list as Array<Record<string, unknown>>) {
        // Encryption keys are listed beside signing keys in a Keycloak realm. Only signing keys
        // may vouch for a token.
        if (jwk.use && jwk.use !== 'sig') continue;
        try {
            const key = createPublicKey({ key: jwk as never, format: 'jwk' });
            if (typeof jwk.kid === 'string') keys.set(jwk.kid, key); else unnamed.push(key);
        } catch { /* a key we cannot read cannot vouch for anything */ }
    }

    jwks = { keys, unnamed, at: Date.now() };
    return jwks;
}

/** The forced refetch after an unknown `kid` is rate-limited, so a stream of junk tokens cannot make us hammer SHOPRO. */
let lastForcedRefetch = 0;

async function keyFor(kid: unknown): Promise<KeyObject[]> {
    let set = await loadKeys();
    if (typeof kid === 'string') {
        let key = set.keys.get(kid);
        // SHOPRO rotated its key since we last looked. Look once more, not on every token.
        if (!key && Date.now() - lastForcedRefetch > 60_000) {
            lastForcedRefetch = Date.now();
            set = await loadKeys(true);
            key = set.keys.get(kid);
        }
        return key ? [key] : [];
    }
    return [...set.keys.values(), ...set.unnamed];
}

/**
 * Verify a JWT SHOPRO signed: signature against its published keys, issuer, and expiry.
 * Audience is checked by the caller, because ID tokens and events name it differently.
 */
async function verifySignedJwt(token: string, options: { audience?: string; maxAgeSeconds?: number }): Promise<jwt.JwtPayload> {
    const decoded = jwt.decode(token, { complete: true });
    if (!decoded || typeof decoded.payload !== 'object') {
        throw new ShoproError('invalid', 'Not a JWT.');
    }
    const alg = decoded.header.alg as jwt.Algorithm;
    if (!ALGORITHMS.includes(alg)) {
        throw new ShoproError('invalid', 'Token signed with an algorithm SHOPRO does not use.', { alg });
    }

    const candidates = await keyFor(decoded.header.kid);
    if (!candidates.length) throw new ShoproError('invalid', 'Token signed with a key SHOPRO does not publish.', { kid: decoded.header.kid });

    const { issuer } = settings();
    let lastError: unknown;
    for (const key of candidates) {
        try {
            return jwt.verify(token, key, {
                algorithms:     [alg],
                issuer,
                ...(options.audience ? { audience: options.audience } : {}),
                clockTolerance: CLOCK_TOLERANCE_SECONDS,
                ...(options.maxAgeSeconds ? { maxAge: options.maxAgeSeconds } : {}),
            }) as jwt.JwtPayload;
        } catch (err) {
            lastError = err;
        }
    }

    const reason = (lastError as Error | undefined)?.message ?? 'unknown';
    // An issuer or audience mismatch is a configuration fault, not a bad token: the QA realm's
    // token presented to production, or a client id that differs from the one registered.
    const category: ShoproErrorCategory = /jwt (issuer|audience) invalid/.test(reason) ? 'config' : 'invalid';
    throw new ShoproError(category, `Token rejected: ${reason}`);
}

// ── The authorization request ────────────────────────────────────────────────

export async function authorizeUrl(input: { state: string; nonce: string; codeChallenge: string }): Promise<string> {
    const { clientId, redirectUri } = settings();
    const { authorization_endpoint } = await discover();
    const url = new URL(authorization_endpoint);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid');
    url.searchParams.set('state', input.state);
    url.searchParams.set('nonce', input.nonce);
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
}

// ── Token endpoint ───────────────────────────────────────────────────────────

export interface ShoproTokens {
    id_token?:      string;
    access_token?:  string;
    refresh_token?: string;
    expires_in?:    number;
    refresh_expires_in?: number;
}

/**
 * Client authentication as SHOPRO advertises it: HTTP Basic when offered, else the form body.
 * RFC 6749 §2.3.1 has both halves form-encoded before they are joined, which a secret with a
 * `:` or `%` in it depends on.
 */
async function tokenRequest(params: Record<string, string>): Promise<ShoproTokens> {
    const { clientId, clientSecret } = settings();
    const meta = await discover();
    const methods = meta.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    const basic = methods.includes('client_secret_basic') || !methods.includes('client_secret_post');

    const body = new URLSearchParams(params);
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    if (basic) {
        const pair = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
        headers.Authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
    } else {
        body.set('client_id', clientId);
        body.set('client_secret', clientSecret);
    }

    const { status, body: answer } = await getJson(meta.token_endpoint, { method: 'POST', headers, body });
    const result = (answer ?? {}) as ShoproTokens & { error?: string; error_description?: string };
    if (status === 200 && !result.error) return result;

    // invalid_grant: the code (or refresh token) is spent, expired, or not ours to redeem — for a
    // signed-in session this is SHOPRO saying the central session is over. invalid_client and
    // unauthorized_client are our configuration. Anything else, SHOPRO is not well.
    const error = result.error ?? `http_${status}`;
    const category: ShoproErrorCategory =
        error === 'invalid_grant' ? 'expired'
        : error === 'invalid_client' || error === 'unauthorized_client' || error === 'invalid_request' ? 'config'
        : 'unavailable';
    throw new ShoproError(category, `SHOPRO token endpoint refused: ${error}`, { status, error });
}

/** Redeem the authorization code, server-side, with the verifier that never left this server. */
export function exchangeCode(code: string, codeVerifier: string): Promise<ShoproTokens> {
    return tokenRequest({
        grant_type:    'authorization_code',
        code,
        redirect_uri:  settings().redirectUri,
        code_verifier: codeVerifier,
    });
}

/** Ask SHOPRO whether the central session still stands, by redeeming the refresh token. */
export function refresh(refreshToken: string): Promise<ShoproTokens> {
    return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
}

// ── Checking what came back ──────────────────────────────────────────────────

export interface ShoproIdentity {
    issuer:   string;
    subject:  string;
    /** Seconds since the epoch, from the token's own `exp`. */
    expires:  number;
}

/**
 * The ID token checks the guide lists: signature, issuer, audience, expiry, nonce and subject.
 *
 * Audience follows OpenID Connect Core §3.1.3.7: our client id must be among `aud`, and when it
 * is not the only one, `azp` must name us — otherwise a token SHOPRO issued to another client
 * that merely lists us could be replayed here.
 */
export async function verifyIdToken(idToken: unknown, expectedNonce: string | null): Promise<ShoproIdentity> {
    if (typeof idToken !== 'string' || !idToken) throw new ShoproError('invalid', 'SHOPRO returned no ID token.');
    const { clientId, issuer } = settings();

    const claims = await verifySignedJwt(idToken, { audience: clientId });

    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (audiences.length > 1 && claims.azp !== clientId) {
        throw new ShoproError('invalid', 'ID token was issued to another party.', { azp: claims.azp });
    }
    if (claims.azp !== undefined && claims.azp !== clientId) {
        throw new ShoproError('invalid', 'ID token was issued to another party.', { azp: claims.azp });
    }
    // On a refresh the nonce is not required again, but if one is present it must still be ours.
    if (expectedNonce !== null && claims.nonce !== expectedNonce) {
        throw new ShoproError('invalid', 'ID token nonce does not match this sign-in.');
    }
    if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) {
        throw new ShoproError('invalid', 'ID token has no subject.');
    }
    if (typeof claims.exp !== 'number') {
        throw new ShoproError('invalid', 'ID token has no expiry.');
    }

    return { issuer, subject: claims.sub, expires: claims.exp };
}

/**
 * A signed event SHOPRO sends to us — the account-withdrawal notice.
 *
 * Read as a Security Event Token (RFC 8417): a JWT SHOPRO signs with its published keys, with
 * `iss` SHOPRO, `aud` our client id, a unique `jti`, and the person's subject either as `sub`
 * or inside an entry of `events`. The guide says the event is signed but not its exact shape,
 * so the subject is looked for in each place a SET may carry it.
 */
export interface ShoproEvent {
    id:      string;
    subject: string;
    types:   string[];
    issuedAt: number | null;
}

export async function verifySignedEvent(token: unknown): Promise<ShoproEvent> {
    if (typeof token !== 'string' || !token) throw new ShoproError('invalid', 'No event token.');
    const { clientId } = settings();

    const claims = await verifySignedJwt(token, { audience: clientId });

    if (typeof claims.jti !== 'string' || !claims.jti || claims.jti.length > 255) {
        throw new ShoproError('invalid', 'Event has no id.');
    }

    const events = claims.events && typeof claims.events === 'object' ? claims.events as Record<string, unknown> : {};
    let subject = typeof claims.sub === 'string' ? claims.sub : '';
    if (!subject) {
        for (const payload of Object.values(events)) {
            const p = (payload ?? {}) as { sub?: unknown; subject?: { sub?: unknown } };
            const found = typeof p.sub === 'string' ? p.sub : typeof p.subject?.sub === 'string' ? p.subject.sub : '';
            if (found) { subject = found; break; }
        }
    }
    if (!subject || subject.length > 255) throw new ShoproError('invalid', 'Event names no account.');

    return {
        id:       claims.jti,
        subject,
        types:    Object.keys(events),
        issuedAt: typeof claims.iat === 'number' ? claims.iat : null,
    };
}
