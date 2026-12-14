import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDuffelOrder } from '@/lib/flights/duffel';
import { findDuffelOrderId } from '@/repositories/adminBookings.repository';
import { readStaffDuffelOrder } from '@/services/staffDuffelOrder.service';

vi.mock('@/lib/flights/duffel', () => ({ getDuffelOrder: vi.fn() }));
vi.mock('@/repositories/adminBookings.repository', () => ({ findDuffelOrderId: vi.fn() }));

const bookingId = 'b97dc249-54cb-4498-9a3c-b13feca65521';
const order = {
    id: 'ord_saved', booking_reference: 'AIR123', created_at: '2026-10-27T08:50:57Z',
    documents: [{ type: 'electronic_ticket', unique_identifier: 'private-ticket-number' }],
    passengers: [{ email: 'private@example.test' }],
};

describe('staff Duffel order read', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.mocked(findDuffelOrderId).mockResolvedValue(order.id);
    });

    it('reads the saved order and returns only the staff summary', async () => {
        vi.mocked(getDuffelOrder).mockResolvedValue(order);
        expect(await readStaffDuffelOrder(bookingId)).toEqual({
            status: 'ticketed', airlineReference: 'AIR123', ticketCount: 1,
            orderedAt: order.created_at, cancelledAt: null, checkedAt: expect.any(String),
        });
        expect(findDuffelOrderId).toHaveBeenCalledWith(bookingId);
        expect(getDuffelOrder).toHaveBeenCalledWith(order.id);
    });

    it('retains the cancellation even if ticket documents are still on the order', async () => {
        vi.mocked(getDuffelOrder).mockResolvedValue({ ...order, cancelled_at: '2026-10-28T00:00:00Z' });
        expect(await readStaffDuffelOrder(bookingId)).toMatchObject({ status: 'cancelled', ticketCount: 1 });
    });

    it('reports pending payment when there is no readable e-ticket', async () => {
        vi.mocked(getDuffelOrder).mockResolvedValue({ ...order, documents: [{ type: 'electronic_ticket' }],
            payment_status: { awaiting_payment: true } });
        expect(await readStaffDuffelOrder(bookingId)).toMatchObject({ status: 'awaiting_payment', ticketCount: 0 });
    });

    it('never contacts Duffel without an eligible local order', async () => {
        vi.mocked(findDuffelOrderId).mockResolvedValue(null);
        await expect(readStaffDuffelOrder(bookingId)).rejects.toMatchObject({ statusCode: 404, code: 'DUFFEL_ORDER_MISSING' });
        expect(getDuffelOrder).not.toHaveBeenCalled();
    });

    it('rejects a mismatched supplier response', async () => {
        vi.mocked(getDuffelOrder).mockResolvedValue({ ...order, id: 'ord_other' });
        await expect(readStaffDuffelOrder(bookingId)).rejects.toMatchObject({ statusCode: 502, code: 'DUFFEL_RESPONSE' });
    });

    it.each([[404, 'DUFFEL_ORDER_NOT_FOUND'], [429, 'DUFFEL_RATE_LIMIT'], [403, 'DUFFEL_ACCESS'], [503, 'DUFFEL_UNAVAILABLE']])(
        'explains a supplier %s to staff', async (status, code) => {
            vi.mocked(getDuffelOrder).mockRejectedValue(Object.assign(new Error('raw supplier detail'), { status }));
            await expect(readStaffDuffelOrder(bookingId)).rejects.toMatchObject({ code, message: expect.not.stringContaining('raw supplier detail') });
        },
    );
});
