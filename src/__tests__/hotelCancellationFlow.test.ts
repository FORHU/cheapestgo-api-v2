/**
 * Cancelling a stay, end to end: supplier, money, record, customer.
 *
 * Each leg was verified on its own and the chain never was, which is how CG-EK8YNF reached a
 * guest with a confirmed reservation and no email. What this pins is the *order*, because the
 * order is the safety property: the supplier is asked first and the money moves only once it
 * agrees (ADR-0023), since refunding a guest whose room the property still holds costs us the
 * room. The customer is told last, when the status is final, so the attached receipt is stamped
 * REFUNDED rather than PAID.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config', () => ({ config: { RESEND_API_KEY: '', SITE_URL: 'https://cheapestgo.com' } }));
vi.mock('@/lib/hotels/search', () => ({ runTgxSearch: vi.fn() }));
vi.mock('@/lib/hotels/travelgatex', () => ({ quoteTgx: vi.fn(), bookTgx: vi.fn(), cancelTgx: vi.fn() }));
vi.mock('@/lib/email/send', () => ({ sendTransactionalEmail: vi.fn().mockResolvedValue({ success: true }) }));
vi.mock('@/lib/stripe', () => ({
    stripe: {
        paymentIntents: { retrieve: vi.fn(), search: vi.fn(), cancel: vi.fn(), update: vi.fn(), create: vi.fn(), capture: vi.fn() },
        refunds: { create: vi.fn() },
    },
}));
vi.mock('@/repositories/hotels.repository', () => ({
    HotelsRepository: vi.fn(function (this: any) {
        this.findPolicySnapshot = vi.fn().mockResolvedValue({
            policyType: 'free_cancellation', freeCancelDeadline: null, tiers: [],
        });
        this.openRefund  = vi.fn().mockResolvedValue('refund-log-1');
        this.closeRefund = vi.fn().mockResolvedValue(undefined);
        this.savePolicySnapshot = vi.fn().mockResolvedValue(undefined);
    }),
}));
vi.mock('@/lib/prisma', () => ({
    prisma: { bookings: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn() } },
}));
vi.mock('@/middleware/error.middleware', () => ({
    AppError: class AppError extends Error {
        constructor(public status: number, message: string, public code: string) { super(message); }
    },
}));

import { cancelTgx } from '@/lib/hotels/travelgatex';
import { sendTransactionalEmail } from '@/lib/email/send';
import { stripe } from '@/lib/stripe';
import { prisma } from '@/lib/prisma';
import { HotelsService } from '@/services/hotels.service';

const REF = 'CG-EK8YNF';
const ROW_ID = '706a751d-f5ad-4f25-bd60-7e812950a9f0';
const USER = 'user-123';

const BOOKING = {
    id: ROW_ID, booking_id: REF, user_id: USER, status: 'confirmed',
    provider: 'travelgatex', payment_intent_id: 'pi_live_1',
    provider_metadata: { supplierRef: '46069448', hotelCode: '9866104' },
    property_name: 'The Grand Mansion Menteng', room_name: 'Executive Triple',
    holder_first_name: 'Kevin', holder_last_name: 'Kevin', holder_email: 'kevin@svckmail.com',
    total_price: 313.19, charged_price: 313.19, currency: 'USD',
    check_in: new Date('2026-12-11'), check_out: new Date('2026-12-13'),
};

describe('cancelling a stay reaches the supplier, Stripe, the record and the guest', () => {
    let service: HotelsService;
    const order: string[] = [];

    beforeEach(() => {
        vi.clearAllMocks();
        order.length = 0;
        service = new HotelsService();

        vi.mocked(prisma.bookings.findFirst).mockResolvedValue(BOOKING as never);
        vi.mocked(prisma.bookings.update).mockImplementation((async () => { order.push('status'); return {}; }) as never);
        vi.mocked(cancelTgx).mockImplementation((async () => { order.push('supplier'); return { status: 'CANCELLED' }; }) as never);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 31319, currency: 'usd' } as never);
        vi.mocked(stripe.refunds.create).mockImplementation((async () => { order.push('refund'); return { id: 're_1', status: 'succeeded' }; }) as never);
        vi.mocked(sendTransactionalEmail).mockImplementation((async () => { order.push('email'); return { success: true }; }) as never);
    });

    it('asks the supplier before it moves any money, and tells the guest last', async () => {
        const out = await service.cancelBooking({ bookingRef: REF, userId: USER });

        expect(out.success).toBe(true);
        // The whole point: a refund that outran the supplier would pay out a room we still owe for.
        expect(order.indexOf('supplier')).toBeLessThan(order.indexOf('refund'));
        expect(order.indexOf('refund')).toBeLessThan(order.indexOf('status'));
        expect(order.indexOf('status')).toBeLessThan(order.indexOf('email'));
    });

    it('cancels at the supplier by the reference OTV accepts', async () => {
        await service.cancelBooking({ bookingRef: REF, userId: USER });

        expect(cancelTgx).toHaveBeenCalledWith(expect.objectContaining({
            clientReference: REF,          // OTV rejects the supplier reference; the client one is what works
            supplierReference: '46069448', // carried as the fallback attempt
        }));
    });

    it('refunds the charge through Stripe', async () => {
        await service.cancelBooking({ bookingRef: REF, userId: USER });

        expect(stripe.refunds.create).toHaveBeenCalledWith(
            expect.objectContaining({ payment_intent: 'pi_live_1', amount: 31319 }),
            expect.anything(),
        );
    });

    it('writes a status the dashboard has a badge for', async () => {
        await service.cancelBooking({ bookingRef: REF, userId: USER });

        // booking-card.tsx renders cancelled / cancelled_refunded / cancelled_refund_failed.
        expect(prisma.bookings.update).toHaveBeenCalledWith(expect.objectContaining({
            where: { booking_id: REF },
            data:  expect.objectContaining({ status: 'cancelled_refunded' }),
        }));
    });

    it('emails the guest a refund notice with the receipt attached', async () => {
        await service.cancelBooking({ bookingRef: REF, userId: USER });

        expect(sendTransactionalEmail).toHaveBeenCalledWith(expect.objectContaining({
            to:        'kevin@svckmail.com',
            emailType: 'refund',
            bookingId: REF,
            receipt:   { bookingId: ROW_ID, type: 'hotel' },
        }));
        const html = vi.mocked(sendTransactionalEmail).mock.calls[0][0].html;
        expect(html).toContain('46069448');
        expect(html).toMatch(/returned to the card you paid with/);
    });

    it('calls it a cancellation, not a refund, when nothing comes back', async () => {
        vi.mocked(prisma.bookings.findFirst).mockResolvedValue({ ...BOOKING, payment_intent_id: null } as never);
        vi.mocked(stripe.paymentIntents.search).mockResolvedValue({ data: [] } as never);

        await service.cancelBooking({ bookingRef: REF, userId: USER });

        expect(sendTransactionalEmail).toHaveBeenCalledWith(expect.objectContaining({ emailType: 'cancellation' }));
        expect(stripe.refunds.create).not.toHaveBeenCalled();
    });
});
