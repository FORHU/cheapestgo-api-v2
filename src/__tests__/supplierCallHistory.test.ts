import { expect, it, vi } from 'vitest';
import { latestSupplierCalls } from '@/repositories/adminOperations.repository';

const db = vi.hoisted(() => ({ findMany: vi.fn(), $executeRaw: vi.fn(), $transaction: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ prisma: { ...db, api_logs: { findMany: db.findMany } } }));

it('explains archived Duffel calls without returning raw URLs or payloads', async () => {
    const record = {
        provider: 'duffel',
        response_status: 429,
        duration_ms: 354,
        created_at: new Date(),
        method: 'POST',
    };
    db.$transaction.mockResolvedValue([
        0,
        [
            { ...record, endpoint: 'https://api.duffel.com/air/offer_requests?passenger=PRIVATE' },
            { ...record, endpoint: '/air/orders/PRIVATE' },
            { ...record, endpoint: '/unrecognized/PRIVATE' },
        ],
    ]);
    const rows = await latestSupplierCalls('duffel');
    expect(rows.map((r) => r.operation)).toEqual(['Flight search', 'Order activity', null]);
    expect(JSON.stringify(rows)).not.toContain('PRIVATE');
    expect(db.findMany.mock.calls[0][0].select).not.toHaveProperty('request_params');
});
