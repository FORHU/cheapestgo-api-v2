import { expect, it, vi } from 'vitest';
import { supplierEvents, supplierFetch, supplierJson, supplierEvidence, type SupplierEvent } from '@/lib/observability/suppliers';
it('records every real attempt, including HTTP 200 with zero or partial inventory and timeouts', async () => {
    const seen: SupplierEvent[] = [];
    const listener = (value: unknown) => { seen.push(value as SupplierEvent); };
    const before = supplierEvidence().find(e => e.provider === 'travelgatex')?.failures ?? 0;
    supplierEvents.subscribe(listener);
    try {
        for (const search of [{ options: [] }, { options: [{}], warnings: [{}] }, { options: [{}] }, { options: [], warnings: [{ type: '104' }] }]) {
            const send = vi.fn().mockResolvedValue(Response.json({ data: { hotelX: { search } }, private: 'PRIVATE' }));
            const res = await supplierFetch('travelgatex', 'search', 'https://private.test/PRIVATE', undefined, send);
            expect((await supplierJson(res)).private).toBe('PRIVATE');
            expect(send).toHaveBeenCalledOnce();
        }
        const timeout = new DOMException('PRIVATE', 'TimeoutError');
        await expect(supplierFetch('travelgatex', 'search', '', undefined, vi.fn().mockRejectedValue(timeout))).rejects.toBe(timeout);
        expect(seen.filter(e => e.phase === 'attempt')).toHaveLength(5);
        expect(seen.filter(e => e.phase === 'result').map(e => e.business)).toEqual(['zero', 'partial', 'success', 'timeout']);
        expect(seen[0].attemptId).toBe(seen[1].attemptId);
        expect(JSON.stringify(seen)).not.toContain('PRIVATE');
        // One upstream failure can have both HTTP and business outcome evidence.
        const beforeHttpFailure = supplierEvidence().find(e => e.provider === 'travelgatex')?.failures ?? 0;
        expect(beforeHttpFailure).toBeGreaterThan(before);
        const rejected = await supplierFetch('travelgatex','search','https://example.invalid', undefined,
            vi.fn().mockResolvedValue(Response.json({ errors: [{ code: '104' }] }, { status: 503 })));
        await supplierJson(rejected);
        expect(supplierEvidence().find(e => e.provider === 'travelgatex')?.failures).toBe(beforeHttpFailure + 1);
        expect(supplierEvidence().find(e => e.provider === 'travelgatex')).toMatchObject({ success: expect.any(Number), failure: expect.any(Number) });
    } finally { supplierEvents.unsubscribe(listener); }
});
