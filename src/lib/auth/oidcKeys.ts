/**
 * The RS256 keypair partner ID tokens are signed with, and the JWKS that lets a partner
 * verify them.
 *
 * **Why not the HS256 secret the rest of the system uses.** HS256 is symmetric: the key that
 * verifies a token is the key that mints one. Giving Shopro what they need to check our
 * tokens would give them what they need to forge a session for any user in the database.
 * RS256 splits that — they get the public half, which can only verify.
 *
 * So this is a second key with a separate job, and first-party sessions are untouched. The
 * two must never be interchangeable: `JWT_SECRET` stays out of this file entirely.
 */

import { createPublicKey, createHash, type KeyObject } from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '@/config';

export interface Jwk {
    kty: 'RSA';
    use: 'sig';
    alg: 'RS256';
    kid: string;
    n:   string;
    e:   string;
}

/**
 * Parsed once. Reading and parsing a PEM on every token is wasted work on a path a partner
 * hits on every sign-in, and a key that fails to parse should fail at the first request
 * rather than intermittently.
 */
let cached: { privatePem: string; publicKey: KeyObject; kid: string } | undefined;

/** Whether the provider is configured at all. Lets the routes 404 rather than 500. */
export function oidcConfigured(): boolean {
    return Boolean(config.OIDC_PRIVATE_KEY && config.OIDC_ISSUER);
}

function keys() {
    if (cached) return cached;

    const privatePem = config.OIDC_PRIVATE_KEY;
    if (!privatePem) throw new Error('OIDC_PRIVATE_KEY is not set: the provider cannot sign tokens.');

    // Newlines survive a .env round trip as the two characters `\` and `n`. Restoring them
    // here means an operator can paste a PEM into SSM on one line, which is the only way it
    // fits through the deploy workflow's env file.
    const pem = privatePem.includes('\\n') ? privatePem.replace(/\\n/g, '\n') : privatePem;

    const publicKey = createPublicKey({ key: pem, format: 'pem' });

    // Derived from the key rather than configured separately. A `kid` that does not match the
    // key it names is the failure where a partner caches our JWKS and then silently rejects
    // every token — and the only fix is a cache expiry nobody controls.
    const kid = config.OIDC_KEY_ID?.trim()
        || createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('base64url').slice(0, 16);

    cached = { privatePem: pem, publicKey, kid };
    return cached;
}

/** Discard the parsed key. Tests only — production reads one key for the life of the process. */
export function resetOidcKeysForTests(): void {
    cached = undefined;
}

/** The public half, in the shape `/.well-known/jwks.json` serves. */
export function publicJwks(): { keys: Jwk[] } {
    const { publicKey, kid } = keys();
    const { n, e } = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
    return { keys: [{ kty: 'RSA', use: 'sig', alg: 'RS256', kid, n, e }] };
}

export interface IdTokenClaims {
    sub:   string;
    aud:   string;
    email?: string;
    email_verified?: boolean;
    name?:  string;
    picture?: string;
    nonce?: string;
    /** Seconds since the epoch, when the person actually authenticated. */
    auth_time?: number;
}

/**
 * Mint an ID token.
 *
 * `iss` and `aud` are set here rather than by the caller: a token issued with the wrong
 * audience is one a partner will accept on behalf of a different partner, and that is not a
 * decision any call site should be able to get wrong.
 */
export function signIdToken(claims: IdTokenClaims, expiresInSeconds = 3600): string {
    const { privatePem, kid } = keys();
    const { aud, ...rest } = claims;

    return jwt.sign(rest, privatePem, {
        algorithm: 'RS256',
        keyid:     kid,
        issuer:    config.OIDC_ISSUER,
        audience:  aud,
        expiresIn: expiresInSeconds,
    });
}

/**
 * Mint a Security Event Token (RFC 8417) for a partner, signed with the same key as our ID
 * tokens, so a partner verifies it with the JWKS it already uses for sign-in.
 *
 * `typ` is `secevent+jwt` (RFC 8417 §2.3) so it can never be mistaken for an ID token, and it
 * has no `exp`: an event states that something happened, and a late delivery is still true.
 * The partner de-duplicates by `jti`.
 */
export function signSecurityEvent(input: {
    audience: string;
    jti:      string;
    events:   Record<string, unknown>;
}): string {
    const { privatePem, kid } = keys();
    return jwt.sign({ jti: input.jti, events: input.events }, privatePem, {
        algorithm: 'RS256',
        keyid:     kid,
        issuer:    config.OIDC_ISSUER,
        audience:  input.audience,
        header:    { alg: 'RS256', kid, typ: 'secevent+jwt' },
    });
}

/**
 * Verify one of our own ID tokens. Used by the tests and the bundled test client, not by the
 * request path — we never consume what we issue.
 */
export function verifyIdToken(token: string, audience: string): jwt.JwtPayload {
    const { publicKey } = keys();
    return jwt.verify(token, publicKey, {
        algorithms: ['RS256'],
        issuer:     config.OIDC_ISSUER,
        audience,
    }) as jwt.JwtPayload;
}

/**
 * Verify an access token at `/userinfo`.
 *
 * Unlike {@link verifyIdToken} the audience is **read, not asserted**: the token is ours and
 * `aud` names whichever partner it was minted for, so pinning it to one value would reject
 * every client but that one. The signature and issuer are what establish it is genuine;
 * `aud` is then information about it.
 *
 * `algorithms` is pinned so a token presented as `alg: none` — or HS256 signed with the
 * public key as its secret — cannot verify. Leaving it off is the classic JWT bypass.
 */
export function verifyAccessToken(token: string): jwt.JwtPayload {
    const { publicKey } = keys();
    return jwt.verify(token, publicKey, {
        algorithms: ['RS256'],
        issuer:     config.OIDC_ISSUER,
    }) as jwt.JwtPayload;
}
