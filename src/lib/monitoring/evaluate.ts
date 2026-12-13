/**
 * Threshold evaluation against Postgres, in place of Prometheus (#194).
 *
 * The alert rules in `monitoring/rules/platform.yml` are correct and stay correct, but nothing
 * evaluates them: the collector, Prometheus and Alertmanager are not deployed, because the
 * production box has 3,835 MiB and no swap with the booking path on it (see
 * `docs/runbooks/monitoring-host.md`). Worse, every one of those rules reads a metric the API
 * only emits when `TELEMETRY_ENDPOINT` is set — which in production it is not — so the rules
 * would have no series to read even if Prometheus were running.
 *
 * This reads the booking tables instead. They are written unconditionally by the money paths,
 * with no telemetry, no exporter and no collector in between, which makes them the one failure
 * record that exists in production today.
 *
 * **What this deliberately does not do.** It does not watch host CPU, memory, disk or telemetry
 * drops — none of those are in Postgres, and Prometheus remains the answer for them. It does
 * not replace the off-host probe (`.github/workflows/uptime-probe.yml`): an evaluator that runs
 * inside the API cannot report that the API is down, which is exactly why that probe is a
 * GitHub Actions workflow and not a cron route.
 *
 * **When the stack does land**, delete this and its crontab line rather than leaving both: two
 * evaluators raising the same condition under different fingerprints is two incidents and two
 * emails for one fault.
 */

import { prisma } from '@/lib/prisma';
import { sendMail } from '@/lib/email/mailer';
import { config } from '@/config';
import { recordAlert, type AlertNotification } from './incidents';

const environment =
    ['production', 'staging', 'development', 'test'].find(e => e === (process.env.DEPLOY_ENV ?? process.env.NODE_ENV)) ?? 'unknown';

export interface Check {
    alertname: string;
    service:   string;
    severity:  'critical' | 'warning';
    /** Fires at or above this many. Deliberately a constant: see the note at the end of this file. */
    threshold: number;
    /** What the number means, and what the person reading the email at 3am should do about it. */
    describe:  (n: number) => string;
    count:     () => Promise<number>;
}

const n = async (rows: Promise<{ n: bigint }[]>): Promise<number> => Number((await rows)[0]?.n ?? 0);

/**
 * Each check reads one table over one window. The windows are wider than the five-minute cadence
 * so a condition is seen by more than one run — a count that straddles the boundary should not
 * resolve and re-fire.
 */
export const checks: Check[] = [
    {
        // The CG-770AZS class: we asked a live supplier to book or cancel and never learned the
        // answer. `finishSupplierAttempt` leaves completed_at NULL exactly here, and the supplier
        // may be holding a reservation this platform cannot see.
        alertname: 'SupplierAttemptUnresolved',
        service:   'hotels',
        severity:  'critical',
        threshold: 1,
        describe: (c) => `${c} supplier booking attempt${c === 1 ? '' : 's'} opened over 15 minutes ago and never closed. `
            + 'The supplier may hold a reservation this platform cannot see. Check the supplier dashboard against '
            + 'supplier_booking_attempts before releasing or capturing anything.',
        count: () => n(prisma.$queryRaw`SELECT count(*)::bigint AS n FROM supplier_booking_attempts
            WHERE status = 'attempted' AND completed_at IS NULL
              AND created_at < now() - interval '15 minutes' AND created_at > now() - interval '24 hours'`),
    },
    {
        // Money taken, supplier not confirmed. The sweep already raises an admin notification for
        // this; it does not email, and CG-EK8YNF sat unread in that bell for six days.
        alertname: 'HotelBookingsNeedReview',
        service:   'hotels',
        severity:  'critical',
        threshold: 1,
        describe: (c) => `${c} hotel booking${c === 1 ? ' has' : 's have'} been held at NEEDS_REVIEW or SUPPLIER_BOOKING for `
            + 'over 30 minutes. The guest has been charged or authorised and the platform has not confirmed the stay. '
            + "Stripe cancels an uncaptured authorisation after seven days; the supplier's free-cancellation window may be shorter.",
        count: () => n(prisma.$queryRaw`SELECT count(*)::bigint AS n FROM hotel_bookings
            WHERE status IN ('NEEDS_REVIEW', 'SUPPLIER_BOOKING') AND created_at < now() - interval '30 minutes'`),
    },
    {
        alertname: 'PaymentCaptureFailures',
        service:   'payments',
        severity:  'critical',
        threshold: 2,
        describe: (c) => `${c} hotel booking payments failed in the last 30 minutes. Either the card path is broken for `
            + 'everyone or Stripe is refusing. Check the Stripe dashboard before telling guests to retry.',
        count: () => n(prisma.$queryRaw`SELECT count(*)::bigint AS n FROM hotel_booking_payments
            WHERE status = 'failed' AND updated_at > now() - interval '30 minutes'`),
    },
    {
        alertname: 'SupplierBookingFailures',
        service:   'hotels',
        severity:  'warning',
        threshold: 3,
        describe: (c) => `${c} supplier booking or cancellation calls failed in the last 15 minutes. `
            + 'Read the error column of the most recent rows in supplier_booking_attempts — a single repeated message '
            + 'is a supplier outage, a spread of them is ours.',
        count: () => n(prisma.$queryRaw`SELECT count(*)::bigint AS n FROM supplier_booking_attempts
            WHERE status = 'failed' AND completed_at > now() - interval '15 minutes'`),
    },
    {
        alertname: 'HotelBookingFailures',
        service:   'hotels',
        severity:  'warning',
        threshold: 3,
        describe: (c) => `${c} hotel bookings reached FAILED or REFUND_FAILED in the last 30 minutes. `
            + 'A FAILED booking should have had its authorisation voided; a REFUND_FAILED one still owes somebody money. '
            + 'Group them by failure_code before assuming one cause.',
        count: () => n(prisma.$queryRaw`SELECT count(*)::bigint AS n FROM hotel_bookings
            WHERE status IN ('FAILED', 'REFUND_FAILED') AND updated_at > now() - interval '30 minutes'`),
    },
    {
        alertname: 'EmailDeliveryFailures',
        service:   'email',
        severity:  'warning',
        threshold: 5,
        describe: (c) => `${c} emails failed to send in the last 30 minutes. Confirmations and vouchers go down this path, `
            + 'so guests may be arriving at a desk with nothing to show. Check the transport credentials and error_message '
            + 'in email_logs.',
        count: () => n(prisma.$queryRaw`SELECT count(*)::bigint AS n FROM email_logs
            WHERE status = 'failed' AND created_at > now() - interval '30 minutes'`),
    },
];

/**
 * Stable per-check, so a condition that fires, clears and fires again is one incident row with a
 * history. Prefixed because Alertmanager's own fingerprints are hashes and must never collide
 * with these if both are ever running.
 */
export const fingerprintOf = (check: Check) => `db:${environment}:${check.alertname}`;

export interface Evaluation {
    firing:   string[];
    resolved: string[];
    /** Checks whose own query threw. An evaluator that silently counts zero is worse than none. */
    errored:  { alertname: string; error: string }[];
    notified: number;
}

export async function evaluateAlerts(): Promise<Evaluation> {
    type Result = { check: Check; count: number } | { check: Check; error: string };
    const results = await Promise.all(checks.map(async (check): Promise<Result> => {
        try { return { check, count: await check.count() }; }
        catch (err: any) { return { check, error: String(err?.message ?? err).slice(0, 300) }; }
    }));

    const fingerprints = checks.map(fingerprintOf);
    // Read the current state before writing it: `recordAlert` is shared with the Alertmanager
    // webhook, where delivery is Alertmanager's job, so it does not report whether the status
    // changed. Here it is this function's job, and an email per evaluation is an email nobody reads.
    const before = new Map(
        (await prisma.monitoring_incidents.findMany({
            where:  { fingerprint: { in: fingerprints } },
            select: { fingerprint: true, status: true },
        }).catch(() => [])).map(r => [r.fingerprint, r.status]),
    );

    const out: Evaluation = { firing: [], resolved: [], errored: [], notified: 0 };

    for (const result of results) {
        const { check } = result;
        if ('error' in result) {
            console.error(`[evaluate-alerts] ${check.alertname} could not be evaluated: ${result.error}`);
            out.errored.push({ alertname: check.alertname, error: result.error });
            continue;
        }

        const fingerprint = fingerprintOf(check);
        const was = before.get(fingerprint);
        const firing = result.count >= check.threshold;

        if (firing) out.firing.push(check.alertname);
        // Nothing to say and nothing to write: never fired, or fired and already resolved.
        else if (was === undefined || was === 'resolved') continue;
        else out.resolved.push(check.alertname);

        const alert: AlertNotification = {
            fingerprint,
            status:      firing ? 'firing' : 'resolved',
            alertname:   check.alertname,
            service:     check.service,
            severity:    check.severity,
            environment,
            summary:     `${check.alertname}: ${result.count} (threshold ${check.threshold})`,
            description: check.describe(result.count),
            actor:       'evaluator',
        };
        await recordAlert(alert);

        // Firing while already firing is the same unresolved condition, so it has already been
        // sent. A resolution is always worth one line, because the firing email asked somebody
        // to go and look.
        if (firing && was === 'firing') continue;
        if (await notify(alert, result.count, check)) out.notified++;
    }

    return out;
}

async function notify(alert: AlertNotification, count: number, check: Check): Promise<boolean> {
    const firing = alert.status === 'firing';
    const subject = firing
        ? `[${alert.severity}] ${alert.alertname} — ${environment}`
        : `[resolved] ${alert.alertname} — ${environment}`;
    const body = firing
        ? `<p><strong>${alert.alertname}</strong> is firing on <strong>${environment}</strong>.</p>`
          + `<p>${check.describe(count)}</p>`
          + `<p>Count ${count}, threshold ${check.threshold}. Service: ${alert.service}.</p>`
        : `<p><strong>${alert.alertname}</strong> has cleared on <strong>${environment}</strong> (now ${count}, `
          + `threshold ${check.threshold}).</p>`;

    const sent = await sendMail({
        from:    'CheapestGo alerts <alerts@mail.cheapestgo.com>',
        to:      config.OPS_ALERT_EMAIL,
        subject,
        html:    body
            + '<hr><p style="color:#666;font-size:12px">Raised by the database evaluator in the API, not by Alertmanager '
            + '&mdash; so it cannot tell you the API itself is down. The off-host probe covers that. '
            + 'See docs/runbooks/alerts-and-incidents.md.</p>',
    });
    if (!sent.ok) console.error(`[evaluate-alerts] could not email ${alert.alertname}: ${sent.error}`);
    return sent.ok;
}

// ponytail: thresholds are constants here, not settings. #214 asks for them to be changeable
// without a deploy, which the Prometheus rule files satisfy by being bind-mounted; a constant in
// a compiled image does not. Make them rows in admin settings if anyone actually needs to tune
// one in anger.
