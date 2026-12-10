/**
 * A receipt may not claim money it does not hold.
 *
 * The PAID stamp was hardcoded until 2026-12-10, and neither the document nor its generator
 * read a payment status. On the day it was found, 18 of the 20 bookings on production were
 * cancelled or refunded and every one of them still rendered PAID for the full amount — on a
 * document reachable by booking UUID with no session, and captioned in our own confirmation
 * email as something to put on an expense claim.
 */

import { describe, expect, it } from 'vitest';
import { paymentStateFor } from '@/services/invoicePdf.service';

describe('what a receipt is allowed to claim', () => {
    it('stamps PAID only for a booking that is actually paid', () => {
        expect(paymentStateFor('confirmed')).toBe('paid');
        expect(paymentStateFor('ticketed')).toBe('paid');
    });

    // The statuses that were on production when this was found.
    it('never stamps PAID on a refunded or cancelled booking', () => {
        for (const status of [
            'cancelled_refunded', 'cancelled_refund_failed', 'refunded',
            'cancelled', 'cancel_failed', 'cancelled_refund_pending',
        ]) {
            expect(paymentStateFor(status), `${status} must not read as paid`).not.toBe('paid');
        }
    });

    it('separates money returned from money kept', () => {
        expect(paymentStateFor('cancelled_refunded')).toBe('refunded');
        expect(paymentStateFor('refunded')).toBe('refunded');
        // Refund attempted and failed: we still hold the money, so "refunded" would be a lie
        // in the customer's favour and "paid" one in ours. Neither; the booking is cancelled.
        expect(paymentStateFor('cancelled_refund_failed')).toBe('cancelled');
    });

    it('falls to unpaid for anything it does not recognise', () => {
        for (const status of ['', null, undefined, 'pending', 'who_knows', 'NEEDS_REVIEW']) {
            expect(paymentStateFor(status as never), `${String(status)} should be unpaid`).toBe('unpaid');
        }
    });
});
