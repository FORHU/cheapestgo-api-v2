/**
 * Telling partners that one of their members deleted their AirangGo account.
 *
 * A partner that signs people in with AirangGo (our OpenID provider, `routes/oauth.route.ts`)
 * keeps an "AirangGo login" on its own accounts. When the person deletes their AirangGo account,
 * the partner removes that login and keeps its own membership. SHOPRO asked for this on
 * December 2026, in the same shape as its withdrawal events to us: a signed event pushed over HTTPS
 * (RFC 8417 Security Event Token, RFC 8935 push delivery). The format is written down for
 * partners in docs/partner-account-events.md.
 *
 * Who is told: every active partner the person granted consent to, which is every partner that
 * has an AirangGo login for them. The events are signed and queued in the same transaction that
 * deletes the account (UsersRepository.deleteAccountData), so a deletion is never recorded without
 * its notices, and delivered afterwards: once straight away, then by the `partner-events` cron
 * until the partner acknowledges, refuses, or the retries run out. A partner with no events
 * address yet keeps its events until one is set.
 */

import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { config } from '@/config';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { oidcConfigured, signSecurityEvent } from '@/lib/auth/oidcKeys';
import { recordOAuthEvent } from '@/lib/auth/oauthClients';

/** The event type a partner matches on. A URI we own, as SHOPRO's own event type is theirs. */
export const ACCOUNT_DELETED_EVENT = 'https://airanggo.com/events/account-deleted';

/** Attempts before an event is given up on. With the backoff below, roughly three days. */
export const MAX_ATTEMPTS = 12;
/** A partner that has not answered in this long has not answered. */
const DELIVERY_TIMEOUT_MS = 10_000;
/** Events that never had an address to go to are dropped after this long. */
const UNDELIVERABLE_AFTER_DAYS = 30;

export interface QueuedEvent {
    clientId: string;
    jti:      string;
    subject:  string;
    token:    string;
}

/**
 * Sign one account-deleted event for each partner the person signed in to with AirangGo.
 *
 * Read before the account's consents are deleted, because the consents are how we know which
 * partners to tell. Nothing is signed when this deployment has no provider key: such a
 * deployment issued no partner sign-ins, so no partner holds a login to remove.
 */
export async function accountDeletedEvents(userId: string): Promise<QueuedEvent[]> {
    if (!oidcConfigured()) return [];

    const partners = await prisma.$queryRaw<{ client_id: string }[]>`
        SELECT c.client_id
        FROM oauth_consents s
        JOIN oauth_clients c ON c.client_id = s.client_id
        WHERE s.user_id = ${userId}::uuid AND c.is_active = true
    `;

    return partners.map(({ client_id }) => {
        const jti = randomUUID();
        const token = signSecurityEvent({
            audience: client_id,
            jti,
            events: {
                [ACCOUNT_DELETED_EVENT]: {
                    // RFC 9493 "iss_sub": the same `iss` and `sub` the partner received in the
                    // person's ID token, so it finds the login it holds without any other data.
                    subject: { format: 'iss_sub', iss: config.OIDC_ISSUER, sub: userId },
                },
            },
        });
        return { clientId: client_id, jti, subject: userId, token };
    });
}

/** Store signed events inside the deletion's own transaction. */
export async function queueEvents(tx: Prisma.TransactionClient, events: QueuedEvent[]): Promise<void> {
    for (const e of events) {
        await tx.$executeRaw`
            INSERT INTO partner_event_deliveries (client_id, jti, event_type, subject, token)
            VALUES (${e.clientId}, ${e.jti}, ${ACCOUNT_DELETED_EVENT}, ${e.subject}, ${e.token})
        `;
    }
}

/** Minutes until the next try after `attempts` failures: 1, 2, 4 … capped at six hours. */
export function backoffMinutes(attempts: number): number {
    return Math.min(2 ** Math.max(0, attempts - 1), 360);
}

/** An address a signed event may be posted to. HTTPS only; plain http for local tests alone. */
function deliverable(uri: string): boolean {
    try {
        const url = new URL(uri);
        if (url.protocol === 'https:') return true;
        return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    } catch {
        return false;
    }
}

type Outcome = 'delivered' | 'retry' | 'refused';

/**
 * RFC 8935 §2.2: 202 means accepted, 400 carries a reason that sending again will not change.
 * Any other 2xx is taken as accepted too. 408 and 429 are the partner asking for patience, and a
 * 5xx or no answer is its outage, so those are tried again; every other 4xx is a refusal.
 */
function classify(status: number): Outcome {
    if (status >= 200 && status < 300) return 'delivered';
    if (status === 408 || status === 429 || status >= 500) return 'retry';
    return 'refused';
}

async function post(uri: string, token: string): Promise<{ outcome: Outcome; detail: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);
    try {
        const res = await fetch(uri, {
            method:  'POST',
            headers: { 'Content-Type': 'application/secevent+jwt', Accept: 'application/json' },
            body:    token,
            signal:  controller.signal,
            redirect: 'error',
        });
        const body = (await res.text().catch(() => '')).slice(0, 500);
        return { outcome: classify(res.status), detail: `HTTP ${res.status}${body ? `: ${body}` : ''}` };
    } catch (err) {
        return { outcome: 'retry', detail: (err as Error).name === 'AbortError' ? 'timeout' : (err as Error).message };
    } finally {
        clearTimeout(timer);
    }
}

interface DueRow {
    id:         string;
    client_id:  string;
    jti:        string;
    subject:    string;
    token:      string;
    attempts:   number;
    events_uri: string | null;
}

/**
 * Send what is due: never delivered, not given up on, its next try reached, and its partner has
 * an address. Safe to run at any time and from more than one place; a partner may see the same
 * event twice, which `jti` lets it ignore.
 */
export async function deliverDue(limit = 50): Promise<{ delivered: number; retrying: number; failed: number }> {
    // Events whose partner never had an address are not kept for ever.
    await prisma.$executeRaw`
        UPDATE partner_event_deliveries d
        SET failed_at = now(), last_error = 'no events address configured'
        FROM oauth_clients c
        WHERE c.client_id = d.client_id AND c.events_uri IS NULL
          AND d.delivered_at IS NULL AND d.failed_at IS NULL
          AND d.created_at < now() - make_interval(days => ${UNDELIVERABLE_AFTER_DAYS}::int)
    `;

    const due = await prisma.$queryRaw<DueRow[]>`
        SELECT d.id, d.client_id, d.jti, d.subject, d.token, d.attempts, c.events_uri
        FROM partner_event_deliveries d
        JOIN oauth_clients c ON c.client_id = d.client_id
        WHERE d.delivered_at IS NULL AND d.failed_at IS NULL
          AND d.next_attempt_at <= now() AND c.events_uri IS NOT NULL
        ORDER BY d.next_attempt_at
        LIMIT ${limit}
    `;

    const tally = { delivered: 0, retrying: 0, failed: 0 };
    for (const row of due) {
        const uri = row.events_uri!;
        const { outcome, detail } = deliverable(uri)
            ? await post(uri, row.token)
            : { outcome: 'refused' as const, detail: 'events address is not HTTPS' };
        const attempts = row.attempts + 1;

        if (outcome === 'delivered') {
            await prisma.$executeRaw`
                UPDATE partner_event_deliveries SET delivered_at = now(), attempts = ${attempts}, last_error = NULL
                WHERE id = ${row.id}::uuid
            `;
            tally.delivered++;
        } else if (outcome === 'retry' && attempts < MAX_ATTEMPTS) {
            await prisma.$executeRaw`
                UPDATE partner_event_deliveries
                SET attempts = ${attempts}, last_error = ${detail},
                    next_attempt_at = now() + make_interval(mins => ${backoffMinutes(attempts)}::int)
                WHERE id = ${row.id}::uuid
            `;
            tally.retrying++;
            continue;
        } else {
            await prisma.$executeRaw`
                UPDATE partner_event_deliveries SET failed_at = now(), attempts = ${attempts}, last_error = ${detail}
                WHERE id = ${row.id}::uuid
            `;
            tally.failed++;
            logger.warn('[partner-events] gave up on an event', { client: row.client_id, jti: row.jti, detail });
        }

        await recordOAuthEvent({
            event:    outcome === 'delivered' ? 'partner_event_delivered' : 'partner_event_failed',
            clientId: row.client_id,
            userId:   row.subject,
            detail:   { jti: row.jti, attempts, ...(outcome === 'delivered' ? {} : { error: detail }) },
        });
    }
    return tally;
}
