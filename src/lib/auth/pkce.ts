/**
 * PKCE (RFC 7636), the part that stops a stolen authorization code being worth anything.
 *
 * The client invents a random `code_verifier`, sends us only its SHA-256 hash
 * (`code_challenge`) when it asks for a code, and sends the verifier itself when it redeems
 * the code. Someone who intercepts the code — out of a browser's history, a referrer header,
 * a proxy log — cannot redeem it without the verifier, which never travelled over the
 * redirect.
 *
 * **`plain` is not supported.** The method where the challenge *is* the verifier offers no
 * protection at all: anyone holding the intercepted code also holds everything needed to
 * redeem it. RFC 7636 permits it for clients that cannot hash; Shopro runs a web server and
 * can. Refusing it outright means there is no downgrade to negotiate.
 */

import { createHash, timingSafeEqual } from 'crypto';

/** The only challenge method accepted. */
export const PKCE_METHOD = 'S256';

/**
 * RFC 7636 §4.1: 43–128 characters from the unreserved set. The lower bound is what makes the
 * verifier unguessable; without it a client could send `a` and satisfy the maths while
 * providing no security.
 */
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

/** base64url of a SHA-256 digest: RFC 7636's `BASE64URL-ENCODE(SHA256(ASCII(verifier)))`. */
export function challengeFor(verifier: string): string {
    return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/**
 * Whether a verifier matches the challenge recorded when the code was issued.
 *
 * Compared with `timingSafeEqual` rather than `===`. The comparison is between two public
 * hashes rather than a secret, so a timing attack here is a weak one, but the cost of using
 * the constant-time primitive is nil and "it was only a hash" is how a real one gets
 * introduced later.
 */
export function verifyPkce(verifier: unknown, challenge: unknown, method: unknown): boolean {
    if (typeof verifier !== 'string' || typeof challenge !== 'string') return false;
    if (method !== undefined && method !== PKCE_METHOD) return false;
    if (!VERIFIER_PATTERN.test(verifier)) return false;

    const expected = Buffer.from(challengeFor(verifier));
    const actual   = Buffer.from(challenge);
    if (expected.length !== actual.length) return false;

    return timingSafeEqual(expected, actual);
}

/**
 * Whether a challenge offered at `/authorize` is one we can later check against.
 *
 * A base64url SHA-256 digest is always 43 characters. Validating the shape here means a
 * malformed challenge is refused while the customer is still on the partner's site, rather
 * than at the token exchange where the only thing left to do is fail.
 */
export function isUsableChallenge(challenge: unknown, method: unknown): challenge is string {
    return method === PKCE_METHOD
        && typeof challenge === 'string'
        && /^[A-Za-z0-9\-_]{43}$/.test(challenge);
}
