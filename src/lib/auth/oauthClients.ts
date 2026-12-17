/**
 * Partner lookup, secret checking, and the `redirect_uri` rule.
 *
 * The redirect rule is the single most security-critical line in the provider, so it lives
 * here on its own rather than inline in a route: **exact string match against the client's
 * own registered list.** No prefix matching, no "starts with the registered origin", no
 * fallback to `SITE_URL`, no normalisation beyond what was registered.
 *
 * `returnOrigin.ts` makes the same argument for our Google sign-in and is worth reading
 * beside this. The difference is the blast radius: there, a bad origin sends our own user to
 * the wrong page of our own site. Here, a bad `redirect_uri` hands an authorization code —
 * redeemable for a session — to whoever controls that address. A prefix match turns any open
 * redirect anywhere on the partner's domain into account takeover on ours.
 *
 * So a mismatch is **refused outright and never redirected**. Sending the error back to an
 * unverified `redirect_uri` would be the very delivery mechanism the check exists to deny.
 */

import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/prisma';

export interface OAuthClient {
    client_id:          string;
    client_secret_hash: string;
    name:               string;
    redirect_uris:      string[];
    allowed_scopes:     string[];
    is_active:          boolean;
}

/** An active partner by id, or null. Inactive is treated as absent: deactivating is a kill switch. */
export async function findClient(clientId: unknown): Promise<OAuthClient | null> {
    if (typeof clientId !== 'string' || !clientId) return null;

    const [row] = await prisma.$queryRaw<OAuthClient[]>`
        SELECT client_id, client_secret_hash, name, redirect_uris, allowed_scopes, is_active
        FROM oauth_clients
        WHERE client_id = ${clientId} AND is_active = true
        LIMIT 1
    `;
    return row ?? null;
}

/**
 * Exact match, and nothing cleverer.
 *
 * Compared before use as a redirect target, so the comparison must not be loosened by any
 * normalisation the registration did not also apply — a trailing slash, a default port and a
 * percent-encoded path are all *different addresses* as far as this is concerned, and a
 * partner who registers one and sends the other gets a refusal, not a guess.
 */
export function redirectUriAllowed(client: OAuthClient, redirectUri: unknown): redirectUri is string {
    return typeof redirectUri === 'string'
        && redirectUri.length > 0
        && client.redirect_uris.includes(redirectUri);
}

/**
 * Check a client secret at the token endpoint.
 *
 * bcrypt, the same helper passwords use, so a leaked `oauth_clients` table does not hand over
 * working partner credentials.
 */
export async function clientSecretValid(client: OAuthClient, secret: unknown): Promise<boolean> {
    if (typeof secret !== 'string' || !secret) return false;
    return bcrypt.compare(secret, client.client_secret_hash);
}

/**
 * Narrow a requested scope list to what the client is allowed, preserving `openid`.
 *
 * Silently dropping scopes rather than refusing: a partner asking for more than it is
 * entitled to is a misconfiguration at their end, and failing the whole sign-in over it
 * strands the customer. What they get back in `scope` tells them what was actually granted,
 * which is the response RFC 6749 §3.3 defines for exactly this case.
 */
export function grantableScopes(client: OAuthClient, requested: unknown): string[] {
    const asked = typeof requested === 'string' && requested.trim()
        ? requested.trim().split(/\s+/)
        : ['openid'];

    const granted = asked.filter(s => client.allowed_scopes.includes(s));
    return granted.includes('openid') ? granted : ['openid', ...granted];
}

/**
 * Record what happened, for the audit table.
 *
 * Never throws and never blocks the flow: an audit row that cannot be written must not be
 * the reason a customer cannot sign in. The failure goes to the log instead, which is itself
 * a record that the record is missing.
 */
export async function recordOAuthEvent(event: {
    event:     string;
    clientId?: string | null;
    userId?:   string | null;
    ip?:       string | null;
    detail?:   Record<string, unknown>;
}): Promise<void> {
    try {
        await prisma.$executeRaw`
            INSERT INTO oauth_events (event, client_id, user_id, ip, detail)
            VALUES (
                ${event.event},
                ${event.clientId ?? null},
                ${event.userId ?? null}::uuid,
                ${event.ip ?? null},
                ${JSON.stringify(event.detail ?? {})}::jsonb
            )
        `;
    } catch (err) {
        console.error('[oauth] audit write failed:', event.event, err);
    }
}
