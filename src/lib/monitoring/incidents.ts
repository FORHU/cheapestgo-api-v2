/**
 * The durable half of alerting (#215).
 *
 * Alertmanager posts every firing and resolution here. `metrics.ts` already shows what is firing
 * by asking Alertmanager directly, but that view is live: restart either process and there is no
 * way to ask whether this failure has happened before, who looked at it, or what they did.
 *
 * **This module writes the incident history.** The email leaves Alertmanager over SMTP and does
 * not touch this code or this database (#214). Nothing here can stop a person being told.
 *
 * **Transitions are buffered across a database outage**, because a database outage is exactly
 * when incidents are being raised — and losing the record of the outage that caused it would be
 * the one gap worth having this table for. The buffer is in memory and bounded: a process
 * restart during an outage loses it, which is a worse-case this deliberately does not solve, and
 * `monitoring_incidents` is not the only record — the email has already gone, and Alertmanager
 * keeps its own state.
 */

import { prisma } from '@/lib/prisma';

export type IncidentStatus = 'firing' | 'acknowledged' | 'resolved';

export interface AlertNotification {
    fingerprint: string;
    status:      'firing' | 'resolved';
    alertname:   string;
    service:     string;
    severity:    string;
    environment?: string | null;
    brand?: string | null;
    summary?:    string | null;
    description?: string | null;
    startsAt?:   string | null;
    /** Who raised it. 'alertmanager' unless something else does the evaluating (see evaluate.ts). */
    actor?:      string;
}

/**
 * How many transitions to hold while the database is unreachable.
 *
 * An outage produces a burst and then silence — Alertmanager groups and repeats rather than
 * re-posting every evaluation — so this is sized for the burst. Past it the oldest are dropped
 * with a count, because an unbounded buffer turns a database outage into a memory outage.
 */
const BUFFER_LIMIT = 500;
interface PendingAlert {
    alert: AlertNotification;
    written: boolean;
}

const buffered: PendingAlert[] = [];
let active: PendingAlert | undefined;
let draining: Promise<number> | undefined;
let retry: NodeJS.Timeout | undefined;
let dropped = 0;

export function bufferedCount(): number { return buffered.length; }
export function droppedCount(): number { return dropped; }

export async function recordAlert(alert: AlertNotification): Promise<'written' | 'buffered'> {
    if (buffered.length >= BUFFER_LIMIT) {
        // The write in progress owns the head until its transaction settles.
        buffered.splice(active === buffered[0] ? 1 : 0, 1);
        dropped++;
    }
    const entry = { alert, written: false };
    buffered.push(entry);
    await drain();
    return entry.written ? 'written' : 'buffered';
}

export function drain(): Promise<number> {
    if (!draining && buffered.length) {
        draining = flush().finally(() => {
            draining = undefined;
            if (retry) clearTimeout(retry);
            retry = undefined;
            // Recovery must also work when the last notification was a resolution
            // and there will be no further webhook or evaluator writes.
            if (buffered.length) retry = setTimeout(() => { void drain(); }, 30_000).unref();
        });
    }
    return draining ?? Promise.resolve(0);
}

async function flush(): Promise<number> {
    let written = 0;
    while (buffered.length) {
        active = buffered[0];
        try {
            await write(active.alert);
            active.written = true;
            buffered.shift();
            written++;
        } catch {
            console.warn(`[incidents] database write deferred (${buffered.length} held, ${dropped} dropped)`);
            break;
        } finally {
            active = undefined;
        }
    }
    return written;
}

async function write(alert: AlertNotification): Promise<void> {
    const now = new Date();
    const resolved = alert.status === 'resolved';

    await prisma.$transaction(async (tx) => {
        const existing = await tx.monitoring_incidents.findUnique({
            where:  { fingerprint: alert.fingerprint },
            select: { id: true, status: true },
        });

        if (!existing) {
            // A resolution for something never recorded is still worth a row: it is evidence the
            // condition existed while this was unreachable.
            const created = await tx.monitoring_incidents.create({
                data: {
                    fingerprint: alert.fingerprint, alertname: alert.alertname, service: alert.service,
                    environment: alert.environment ?? null, severity: alert.severity,
                    source_brand: alert.brand ?? null,
                    status: resolved ? 'resolved' : 'firing',
                    summary: alert.summary ?? null, description: alert.description ?? null,
                    first_seen: alert.startsAt ? new Date(alert.startsAt) : now,
                    last_seen: now, occurrences: 1,
                    ...(resolved ? { resolved_at: now } : {}),
                },
                select: { id: true },
            });
            await tx.monitoring_incident_transitions.create({
                data: { incident_id: created.id, from_status: null, to_status: resolved ? 'resolved' : 'firing', actor: alert.actor ?? 'alertmanager' },
            });
            return;
        }

        const to: IncidentStatus = resolved ? 'resolved' : 'firing';
        // A condition that fires again after being resolved or acknowledged is the same incident
        // recurring — that is the question this table exists to answer — so the row is reused and
        // its acknowledgement cleared, rather than a second row appearing.
        await tx.monitoring_incidents.update({
            where: { fingerprint: alert.fingerprint },
            data: {
                status: to, last_seen: now, updated_at: now,
                severity: alert.severity,
                ...(alert.summary ? { summary: alert.summary } : {}),
                ...(resolved
                    ? { resolved_at: now }
                    : { occurrences: { increment: 1 }, resolved_at: null, acknowledged_by: null, acknowledged_at: null }),
            },
        });
        if (existing.status !== to) {
            await tx.monitoring_incident_transitions.create({
                data: { incident_id: existing.id, from_status: existing.status, to_status: to, actor: alert.actor ?? 'alertmanager' },
            });
        }
    });
}
