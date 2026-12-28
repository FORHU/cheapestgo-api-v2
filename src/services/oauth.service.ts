/**
 * The authorization-code flow's state: issuing a code, redeeming it exactly once, and
 * remembering that a person has approved a partner.
 *
 * ## Codes live in Redis, not Postgres
 *
 * A code is valid for sixty seconds and may be redeemed once. `GETDEL` does read-and-delete
 * in a single round trip, so "fetch it, check it, delete it" cannot interleave with a second
 * request doing the same — which is precisely the replay this is guarding. In Postgres the
 * same guarantee needs a transaction and a row lock to protect a row that is garbage within
 * the minute.
 *
 * ## A Redis failure here must throw
 *
 * Everywhere else in this codebase a Redis outage degrades quietly: a cache miss costs a
 * supplier call, not a booking. Not here. If the code cannot be stored, the token endpoint
 * will have nothing to check the verifier against, and the only ways to "handle" that are to
 * refuse the exchange — an outage either way — or to accept it unchecked, which is an
 * unauthenticated session for anyone who can guess a code. So the failure surfaces at
 * `/authorize`, before a code reaches the browser.
 */

import { randomBytes } from 'crypto';
import { redis } from '@/lib/redis';
import { prisma } from '@/lib/prisma';
import { isDeliverableEmail } from '@/lib/users/accountEmail';

/** Long enough that guessing is hopeless inside the sixty seconds it is alive. */
const CODE_BYTES = 32;

/** RFC 6749 §4.1.2 recommends a maximum of ten minutes; sixty seconds is ample for a redirect. */
export const CODE_TTL_SECONDS = 60;

const codeKey = (code: string) => `oidc:code:${code}`;

export interface AuthorizationCode {
    clientId:      string;
    userId:        string;
    redirectUri:   string;
    scopes:        string[];
    codeChallenge: string;
    nonce?:        string;
    /** Seconds since the epoch. Becomes `auth_time`, so a partner can apply its own max_age. */
    authTime:      number;
}

/**
 * Store a code and return it.
 *
 * `NX` so a collision cannot overwrite a live code — astronomically unlikely with 32 random
 * bytes, but the failure mode would be one customer's session handed to another, and the
 * flag costs nothing.
 */
export async function issueCode(payload: AuthorizationCode): Promise<string> {
    const code = randomBytes(CODE_BYTES).toString('base64url');

    const stored = await redis.set(
        codeKey(code),
        JSON.stringify(payload),
        'EX', CODE_TTL_SECONDS,
        'NX',
    );
    if (stored !== 'OK') throw new Error('Could not store the authorization code.');

    return code;
}

/**
 * Redeem a code, atomically. A second call with the same code returns null, whatever the
 * timing, because the first call already deleted it.
 */
export async function redeemCode(code: unknown): Promise<AuthorizationCode | null> {
    if (typeof code !== 'string' || !code) return null;

    const raw = await redis.getdel(codeKey(code));
    if (!raw) return null;

    try {
        return JSON.parse(raw) as AuthorizationCode;
    } catch {
        return null;
    }
}

/** Whether this person has already approved this partner. Absence is what shows the screen. */
export async function hasConsent(userId: string, clientId: string): Promise<boolean> {
    const [row] = await prisma.$queryRaw<{ ok: boolean }[]>`
        SELECT true AS ok
        FROM oauth_consents
        WHERE user_id = ${userId}::uuid AND client_id = ${clientId} AND revoked_at IS NULL
        LIMIT 1
    `;
    return Boolean(row?.ok);
}

/**
 * Record approval.
 *
 * Upsert on `(user_id, client_id)` so re-approving after a revoke clears `revoked_at` rather
 * than leaving a revoked row to shadow the new one and ask again on every sign-in.
 */
export async function grantConsent(userId: string, clientId: string, scopes: string[]): Promise<void> {
    await prisma.$executeRaw`
        INSERT INTO oauth_consents (user_id, client_id, scopes)
        VALUES (${userId}::uuid, ${clientId}, ${scopes})
        ON CONFLICT (user_id, client_id)
        DO UPDATE SET scopes = EXCLUDED.scopes, granted_at = now(), revoked_at = NULL
    `;
}

/** Withdraw approval. The partner's next silent sign-in becomes a consent screen again. */
export async function revokeConsent(userId: string, clientId: string): Promise<void> {
    await prisma.$executeRaw`
        UPDATE oauth_consents SET revoked_at = now()
        WHERE user_id = ${userId}::uuid AND client_id = ${clientId} AND revoked_at IS NULL
    `;
}

export interface SubjectProfile {
    id:       string;
    email:    string;
    role:     string;
    banned_at: Date | null;
    first_name: string | null;
    last_name:  string | null;
    avatar_url: string | null;
    /** Whether the address has been proved (`users.email_verified_at`). */
    email_verified?: boolean;
}

/** The account a token will describe. */
export async function loadSubject(userId: string): Promise<SubjectProfile | null> {
    const [row] = await prisma.$queryRaw<SubjectProfile[]>`
        SELECT id, email, role, banned_at, first_name, last_name, avatar_url,
               email_verified_at IS NOT NULL AS email_verified
        FROM users WHERE id = ${userId}::uuid LIMIT 1
    `;
    return row ?? null;
}

/**
 * The claims a partner receives, filtered to the scopes actually granted.
 *
 * `email_verified` says whether the address has been proved: by a code from a confirmation
 * email, a password reset, a Google sign-in or a staff invitation. An address that was only typed
 * at sign-up is sent with `email_verified: false`, so a partner does not treat it as the person's.
 * An account with no email (made by SHOPRO sign-in) gets no `email` claim at all: its placeholder
 * is bookkeeping, and a partner must never receive it as an address.
 */
export function claimsFor(user: SubjectProfile, scopes: string[]): Record<string, unknown> {
    const claims: Record<string, unknown> = { sub: user.id };

    if (scopes.includes('email') && isDeliverableEmail(user.email)) {
        claims.email = user.email;
        claims.email_verified = user.email_verified === true;
    }

    if (scopes.includes('profile')) {
        const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
        if (name) claims.name = name;
        if (user.avatar_url) claims.picture = user.avatar_url;
    }

    return claims;
}
