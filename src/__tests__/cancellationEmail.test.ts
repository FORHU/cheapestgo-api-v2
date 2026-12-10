/**
 * A cancelled booking has to say so.
 *
 * `refund` and `cancellation` were declared in `EmailType` from the start and nothing ever sent
 * either. A hotel or flight booking could be cancelled and the money returned without a word to
 * the customer, and on 2026-12-10 thirteen refunded bookings on production had been handled that
 * way. Golf shipped with all four of its emails; this is the gap that left behind.
 */

import { describe, expect, it, vi } from 'vitest';

// Same mock the confirmation-email suite uses: importing the templates reaches `@/config`,
// which validates the whole environment and would otherwise refuse to load under test.
vi.mock('@/config', () => ({ config: { SITE_URL: 'https://cheapestgo.com' } }));

import { buildHotelCancellationHtml } from '@/lib/email/templates';

const BASE = {
    bookingRef: 'CG-EK8YNF', bookingDbId: '706a751d-f5ad-4f25-bd60-7e812950a9f0',
    guestName: 'Kevin Kevin', propertyName: 'The Grand Mansion Menteng',
    checkIn: '2026-12-11', checkOut: '2026-12-13',
    supplierReference: '46069448', currency: 'USD', totalPrice: 313.19,
} as const;

describe('the cancellation email', () => {
    it('tells a refunded guest the amount and where it is going', () => {
        const html = buildHotelCancellationHtml({ ...BASE, refundAmount: 313.19, penaltyAmount: 0, outcome: 'refunded' });
        expect(html).toContain('$313.19');
        expect(html).toMatch(/returned to the card you paid with/);
        expect(html).toContain('CG-EK8YNF');
        // The number the property knows the reservation by, so support can act on one reply.
        expect(html).toContain('46069448');
    });

    it('does not promise money back on a non-refundable rate', () => {
        const html = buildHotelCancellationHtml({ ...BASE, refundAmount: 0, penaltyAmount: 313.19, outcome: 'no_refund' });
        expect(html).toMatch(/non-refundable/);
        expect(html).not.toMatch(/is being returned to the card/);
    });

    it('says a failed refund is ours to finish, not the guest\'s', () => {
        const html = buildHotelCancellationHtml({ ...BASE, refundAmount: 313.19, penaltyAmount: 0, outcome: 'failed' });
        expect(html).toMatch(/could not be completed automatically/);
        expect(html).toMatch(/you do not need to do anything/);
        expect(html).not.toMatch(/within five to ten working days/);
    });

    it('shows a partial refund as fee and refund, not one number', () => {
        const html = buildHotelCancellationHtml({ ...BASE, refundAmount: 200, penaltyAmount: 113.19, outcome: 'refunded' });
        expect(html).toContain('Cancellation fee');
        expect(html).toContain('$113.19');
        expect(html).toContain('$200.00');
    });

    it('escapes what the supplier and the guest put in it', () => {
        const html = buildHotelCancellationHtml({
            ...BASE, propertyName: '<script>alert(1)</script>', guestName: 'Kevin <b>Kevin</b>',
            refundAmount: 0, penaltyAmount: 0, outcome: 'no_refund',
        });
        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;script&gt;');
    });
});
