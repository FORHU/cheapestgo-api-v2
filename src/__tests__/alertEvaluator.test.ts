/**
 * Threshold evaluation against Postgres (#194).
 *
 * What is worth pinning is the delivery discipline, not the SQL. The notification for a genuine
 * `CRITICAL: DB Save Failed` once went unread for a month under 60 identical auto-recovery rows,
 * so an evaluator that runs every five minutes has to email once per transition and then be
 * quiet — and a check whose own query fails must say so rather than count zero and resolve the
 * incident it should have raised.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    findMany:    vi.fn(),
    recordAlert: vi.fn(),
    sendMail:    vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
    prisma: { monitoring_incidents: { findMany: mocks.findMany } },
}));
vi.mock('@/lib/monitoring/incidents', () => ({ recordAlert: mocks.recordAlert }));
vi.mock('@/lib/email/mailer', () => ({ sendMail: mocks.sendMail }));
vi.mock('@/config', () => ({ config: { OPS_ALERT_EMAIL: 'ops@example.invalid' } }));

import { evaluateAlerts, checks, fingerprintOf, type Check } from '@/lib/monitoring/evaluate';

/** Replace every real query with a fixed count, so the test pins the decision, not the SQL. */
function counting(counts: Record<string, number | Error>) {
    for (const check of checks) {
        const value = counts[check.alertname] ?? 0;
        vi.spyOn(check, 'count').mockImplementation(
            value instanceof Error ? () => Promise.reject(value) : () => Promise.resolve(value),
        );
    }
}
const open = (alertname: string, status: string) => {
    const check = checks.find(c => c.alertname === alertname)!;
    return { fingerprint: fingerprintOf(check), status };
};
const named = (alertname: string) => checks.find(c => c.alertname === alertname)!;

beforeEach(() => {
    vi.restoreAllMocks();
    mocks.findMany.mockReset().mockResolvedValue([]);
    mocks.recordAlert.mockReset().mockResolvedValue('written');
    mocks.sendMail.mockReset().mockResolvedValue({ ok: true });
});

describe('deciding what is firing', () => {
    it('says nothing at all when every count is zero', async () => {
        counting({});
        const result = await evaluateAlerts();
        expect(result).toEqual({ firing: [], resolved: [], errored: [], notified: 0 });
        expect(mocks.recordAlert).not.toHaveBeenCalled();
        expect(mocks.sendMail).not.toHaveBeenCalled();
    });

    it('does not fire one short of the threshold, and does fire at it', async () => {
        const check = named('PaymentCaptureFailures');
        expect(check.threshold).toBeGreaterThan(1);

        counting({ PaymentCaptureFailures: check.threshold - 1 });
        expect((await evaluateAlerts()).firing).toEqual([]);

        counting({ PaymentCaptureFailures: check.threshold });
        expect((await evaluateAlerts()).firing).toEqual(['PaymentCaptureFailures']);
    });

    it('records the alert with the check\'s own service, severity and count', async () => {
        counting({ HotelBookingsNeedReview: 2 });
        await evaluateAlerts();

        expect(mocks.recordAlert).toHaveBeenCalledTimes(1);
        expect(mocks.recordAlert.mock.calls[0][0]).toMatchObject({
            alertname: 'HotelBookingsNeedReview',
            service:   'hotels',
            severity:  'critical',
            status:    'firing',
            actor:     'evaluator',
            summary:   expect.stringContaining('2'),
        });
    });
});

describe('how often a person is told', () => {
    it('emails the first time a condition fires', async () => {
        counting({ SupplierBookingFailures: 99 });
        const result = await evaluateAlerts();

        expect(result.notified).toBe(1);
        expect(mocks.sendMail).toHaveBeenCalledTimes(1);
        expect(mocks.sendMail.mock.calls[0][0].to).toBe('ops@example.invalid');
        expect(mocks.sendMail.mock.calls[0][0].subject).toContain('SupplierBookingFailures');
    });

    it('stays quiet while the same condition is still firing', async () => {
        mocks.findMany.mockResolvedValue([open('SupplierBookingFailures', 'firing')]);
        counting({ SupplierBookingFailures: 99 });
        const result = await evaluateAlerts();

        expect(result.firing).toEqual(['SupplierBookingFailures']);
        expect(result.notified).toBe(0);
        expect(mocks.sendMail).not.toHaveBeenCalled();
        // Still written: last_seen and occurrences are how you tell a blip from the fourth time this week.
        expect(mocks.recordAlert).toHaveBeenCalledTimes(1);
    });

    it('emails again once somebody has acknowledged it and it fires on', async () => {
        // An acknowledgement says a person is looking, not that the fault is gone — and
        // recordAlert clears the acknowledgement when it recurs, so this must not go silent.
        mocks.findMany.mockResolvedValue([open('SupplierBookingFailures', 'acknowledged')]);
        counting({ SupplierBookingFailures: 99 });

        expect((await evaluateAlerts()).notified).toBe(1);
    });
});

describe('clearing', () => {
    it('resolves and says so when a firing condition drops below the threshold', async () => {
        mocks.findMany.mockResolvedValue([open('EmailDeliveryFailures', 'firing')]);
        counting({ EmailDeliveryFailures: 0 });
        const result = await evaluateAlerts();

        expect(result.resolved).toEqual(['EmailDeliveryFailures']);
        expect(mocks.recordAlert.mock.calls[0][0]).toMatchObject({ status: 'resolved' });
        expect(mocks.sendMail.mock.calls[0][0].subject).toContain('resolved');
    });

    it('does not re-resolve an incident that is already resolved', async () => {
        mocks.findMany.mockResolvedValue([open('EmailDeliveryFailures', 'resolved')]);
        counting({ EmailDeliveryFailures: 0 });
        const result = await evaluateAlerts();

        expect(result.resolved).toEqual([]);
        expect(mocks.recordAlert).not.toHaveBeenCalled();
        expect(mocks.sendMail).not.toHaveBeenCalled();
    });
});

describe('when the evaluator itself cannot see', () => {
    it('reports a failing query instead of counting zero', async () => {
        mocks.findMany.mockResolvedValue([open('HotelBookingFailures', 'firing')]);
        counting({ HotelBookingFailures: new Error('relation does not exist') });
        const result = await evaluateAlerts();

        expect(result.errored).toEqual([
            { alertname: 'HotelBookingFailures', error: 'relation does not exist' },
        ]);
        // The incident was firing. A query that cannot run is not evidence it has cleared.
        expect(result.resolved).toEqual([]);
        expect(mocks.recordAlert).not.toHaveBeenCalled();
    });

    it('evaluates the other checks when one query fails', async () => {
        counting({ HotelBookingFailures: new Error('timeout'), PaymentCaptureFailures: 99 });
        const result = await evaluateAlerts();

        expect(result.errored).toHaveLength(1);
        expect(result.firing).toEqual(['PaymentCaptureFailures']);
    });

    it('still reports the incident when the email cannot be sent', async () => {
        mocks.sendMail.mockResolvedValue({ ok: false, error: 'SMTP_HOST is not set' });
        counting({ PaymentCaptureFailures: 99 });
        const result = await evaluateAlerts();

        expect(result.firing).toEqual(['PaymentCaptureFailures']);
        expect(result.notified).toBe(0);
        expect(mocks.recordAlert).toHaveBeenCalledTimes(1);
    });
});

describe('the checks themselves', () => {
    it('gives every check a distinct fingerprint, severity and description', () => {
        const prints = checks.map(fingerprintOf);
        expect(new Set(prints).size).toBe(checks.length);
        for (const check of checks as Check[]) {
            expect(check.threshold).toBeGreaterThan(0);
            expect(['critical', 'warning']).toContain(check.severity);
            // The email is the whole product here: a count with no instruction is a count nobody acts on.
            expect(check.describe(1).length).toBeGreaterThan(40);
        }
    });

    it('scopes fingerprints to the environment so staging cannot close a production incident', () => {
        expect(fingerprintOf(named('PaymentCaptureFailures'))).toMatch(/^db:(test|development|staging|production|unknown):/);
    });
});
