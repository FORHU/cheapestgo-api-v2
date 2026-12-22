/**
 * The durable incident record (#215).
 *
 * What is worth pinning is the behaviour under failure, not the happy path: a database outage is
 * exactly when incidents are raised, so losing the record of the outage that caused them would
 * make this table worth less than the live Alertmanager view it exists to improve on.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const tx = vi.hoisted(() => ({
    findUnique: vi.fn(),
    create:     vi.fn(),
    update:     vi.fn(),
    transCreate: vi.fn(),
}));
const prismaMock = vi.hoisted(() => ({ transaction: vi.fn() }));

vi.mock('@/lib/prisma', () => ({
    prisma: {
        $transaction: (fn: (c: unknown) => unknown) => prismaMock.transaction(fn),
    },
}));

import { recordAlert, drain, bufferedCount, droppedCount } from '@/lib/monitoring/incidents';

const client = {
    monitoring_incidents: { findUnique: tx.findUnique, create: tx.create, update: tx.update },
    monitoring_incident_transitions: { create: tx.transCreate },
};

const ALERT = {
    fingerprint: 'abc123', status: 'firing' as const, alertname: 'DatabaseUnavailable',
    service: 'database', severity: 'critical', environment: 'production',
    summary: 'The database is unreachable',
};

function working() {
    prismaMock.transaction.mockImplementation(async (fn: (c: unknown) => unknown) => fn(client));
}
function down() {
    prismaMock.transaction.mockRejectedValue(new Error('connection refused'));
}

describe('recording an incident', () => {
    beforeEach(async () => {
        // Drain first, then clear: draining writes, and a leftover from the previous test
        // would otherwise land in this one's call list.
        tx.findUnique.mockResolvedValue(null);
        tx.create.mockResolvedValue({ id: 'incident-1' });
        working();
        await drain();
        vi.clearAllMocks();
        tx.findUnique.mockResolvedValue(null);
        tx.create.mockResolvedValue({ id: 'incident-1' });
        working();
    });

    it('creates the incident and its first transition together', async () => {
        await expect(recordAlert(ALERT)).resolves.toBe('written');

        expect(tx.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ fingerprint: 'abc123', status: 'firing', service: 'database' }),
        }));
        expect(tx.transCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ to_status: 'firing', actor: 'alertmanager' }),
        }));
    });

    it('treats the same condition firing again as one incident recurring, not a second row', async () => {
        tx.findUnique.mockResolvedValue({ id: 'incident-1', status: 'resolved' });

        await recordAlert(ALERT);

        expect(tx.create).not.toHaveBeenCalled();
        const data = tx.update.mock.calls[0][0].data;
        expect(data.occurrences).toEqual({ increment: 1 });
        // Re-firing clears a stale acknowledgement: somebody acknowledged the last occurrence,
        // not this one.
        expect(data.acknowledged_by).toBeNull();
        expect(data.resolved_at).toBeNull();
    });

    it('writes no transition when the status has not changed', async () => {
        tx.findUnique.mockResolvedValue({ id: 'incident-1', status: 'firing' });

        await recordAlert(ALERT);

        expect(tx.update).toHaveBeenCalled();
        expect(tx.transCreate).not.toHaveBeenCalled();
    });

    it('buffers rather than throwing when the database is down', async () => {
        down();

        await expect(recordAlert(ALERT)).resolves.toBe('buffered');
        expect(bufferedCount()).toBe(1);
    });

    it('drains what it buffered, in the order it happened', async () => {
        down();
        await recordAlert({ ...ALERT, fingerprint: 'one' });
        await recordAlert({ ...ALERT, fingerprint: 'two' });
        expect(bufferedCount()).toBe(2);

        working();
        await drain();

        expect(bufferedCount()).toBe(0);
        const order = tx.create.mock.calls.map((c) => c[0].data.fingerprint);
        expect(order).toEqual(['one', 'two']);
    });

    it('drains automatically on the next successful write', async () => {
        down();
        await recordAlert({ ...ALERT, fingerprint: 'held' });

        working();
        await recordAlert({ ...ALERT, fingerprint: 'live' });

        expect(bufferedCount()).toBe(0);
    });

    it('records the backlog before concurrent recovery notifications, once each', async () => {
        down();
        await recordAlert({ ...ALERT, fingerprint: 'held' });
        working();
        await Promise.all(['first', 'second'].map(fingerprint => recordAlert({ ...ALERT, fingerprint })));
        expect(tx.create.mock.calls.map(([call]) => call.data.fingerprint)).toEqual(['held', 'first', 'second']);
        expect(bufferedCount()).toBe(0);
    });

    it('resumes after recovery when no more notifications arrive', async () => {
        vi.useFakeTimers();
        try {
            down();
            await recordAlert(ALERT);
            working();
            await vi.advanceTimersByTimeAsync(30_000);
            expect(tx.create).toHaveBeenCalledOnce();
            expect(bufferedCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('drops the oldest rather than growing without bound', async () => {
        // An unbounded buffer turns a database outage into a memory outage.
        down();
        const before = droppedCount();
        for (let i = 0; i < 520; i++) await recordAlert({ ...ALERT, fingerprint: `f${i}` });

        expect(bufferedCount()).toBeLessThanOrEqual(500);
        expect(droppedCount()).toBeGreaterThan(before);

        working();
        await drain();
    });

    it('records a resolution for something it never saw fire', async () => {
        // Evidence the condition existed while this was unreachable.
        tx.findUnique.mockResolvedValue(null);

        await recordAlert({ ...ALERT, status: 'resolved' });

        expect(tx.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'resolved' }),
        }));
    });
});
