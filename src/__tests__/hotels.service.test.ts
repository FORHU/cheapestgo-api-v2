import { once } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks ─────────────────────────────────────────────────────────────────────

// The service now reaches the confirmation email, which reads config. Stubbed so the suite
// does not need a real environment to construct one.
vi.mock('@/lib/hotels/markupPolicy', () => ({ hotelMarkupEnabled: vi.fn(async () => true) }));

vi.mock('@/config', () => ({ config: { SMTP_HOST: '', SITE_URL: 'https://cheapestgo.com' } }));

vi.mock('@/services/exchange-rates.service', () => ({
    ExchangeRatesService: class {
        async getLiveRates() { return { rates: { USD: 1, PHP: 1/64, KRW: 1/1390 }, fetchedAt: Date.now() }; }
    },
}));

vi.mock('@/lib/hotels/search', () => ({
    runTgxSearch: vi.fn(),
}));

vi.mock('@/lib/hotels/travelgatex', () => ({
    quoteTgx:  vi.fn(),
    bookTgx:   vi.fn(),
    cancelTgx: vi.fn(),
}));

vi.mock('@/lib/stripe', () => ({
    stripe: {
        paymentIntents: {
            create:   vi.fn(),
            retrieve: vi.fn(),
            capture:  vi.fn(),
            cancel:   vi.fn(),
            update:   vi.fn(),
            search:   vi.fn(),
        },
        refunds: {
            create: vi.fn(),
        },
    },
}));

vi.mock('@/repositories/hotels.repository', () => ({
    HotelsRepository: vi.fn(function(this: any) {
        this.recordSearchDemand   = vi.fn().mockResolvedValue(undefined);
        this.findHotelContent     = vi.fn();
        this.findFeaturedDealByCity = vi.fn();
        this.findHotelReviews     = vi.fn();
        this.findHotelReviewItems = vi.fn();
        this.savePrebookQuote     = vi.fn().mockResolvedValue(undefined);
        this.savePolicySnapshot   = vi.fn().mockResolvedValue(undefined);
        // Cancellation reads the terms recorded at booking time. Null is the
        // "no policy on record" path, which refuses to refund rather than guess.
        this.findPolicySnapshot   = vi.fn().mockResolvedValue(null);
        this.openRefund           = vi.fn().mockResolvedValue('refund-log-1');
        this.closeRefund          = vi.fn().mockResolvedValue(undefined);
        // Checkout charges from this row rather than the client's payload, so these
        // cases have to supply one; a null here is the QUOTE_NOT_FOUND path.
        this.findPrebookQuote     = vi.fn();
    }),
}));

vi.mock('@/lib/prisma', () => ({
    prisma: {
        bookings: {
            findFirst: vi.fn(),
            findUnique: vi.fn(),
            create: vi.fn(),
            update: vi.fn(),
        },
    },
}));

vi.mock('@/middleware/error.middleware', () => ({
    AppError: class AppError extends Error {
        constructor(public status: number, message: string, public code: string) {
            super(message);
        }
    },
}));


vi.mock('crypto', async (importOriginal) => {
    const actual = await importOriginal<typeof import('crypto')>();
    return { ...actual };
});

// ── Imports (after mocks) ──────────────────────────────────────────────────────

import { runTgxSearch } from '@/lib/hotels/search';
import { bookTgx, cancelTgx } from '@/lib/hotels/travelgatex';
import { stripe } from '@/lib/stripe';
import { HotelsService } from '@/services/hotels.service';
import { HotelProviderError } from '@/lib/hotels/providers/types';
import { prisma } from '@/lib/prisma';

// ── Fixtures ───────────────────────────────────────────────────────────────────

const SEARCH_PARAMS = {
    destination: 'Bangkok',
    checkIn:     '2026-09-01',
    checkOut:    '2026-09-05',
    adults:      2,
    countryCode: 'TH',
};

const MOCK_SEARCH_RESULT = {
    data: [{ hotelId: 'H1', name: 'The Grand', price: 120, currency: 'USD' }],
    totalCount: 1,
};


const OPTION_REF = 'quote-token-xyz';
const BOOKING_REF = 'CG-user1-1234567890';
const PI_ID       = 'pi_test_abc';
const USER_ID     = 'user-123';

// ── Tests ──────────────────────────────────────────────────────────────────────

let service: HotelsService;

beforeEach(() => {
    vi.clearAllMocks();
    service = new HotelsService();
    // default prisma stubs (tests that need specific values override these)
    vi.mocked(prisma.bookings.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.bookings.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.bookings.create).mockResolvedValue({} as any);
    vi.mocked(prisma.bookings.update).mockResolvedValue({} as any);
});

// ─── search() ─────────────────────────────────────────────────────────────────

describe('HotelsService.search()', () => {
    it('calls runTgxSearch with the search params', async () => {
        vi.mocked(runTgxSearch).mockResolvedValue(MOCK_SEARCH_RESULT as any);

        await service.search(SEARCH_PARAMS);

        expect(runTgxSearch).toHaveBeenCalledWith(
            expect.objectContaining({
                cityName: 'Bangkok',
                checkin:  '2026-09-01',
                checkout: '2026-09-05',
                adults:   2,
            })
        );
    });

    it('returns the search results', async () => {
        vi.mocked(runTgxSearch).mockResolvedValue(MOCK_SEARCH_RESULT as any);

        const result: any = await service.search(SEARCH_PARAMS);

        // The supplier's listing comes back as it was, with the whole stay added beside the
        // nightly rate: 120 a night over the four nights of the stay.
        expect(result.totalCount).toBe(MOCK_SEARCH_RESULT.totalCount);
        expect(result.data).toEqual([
            { ...MOCK_SEARCH_RESULT.data[0], stayTotal: 480, nights: 4, retail: { total: 518.96, nightly: 129.74, currency: 'USD' } },
        ]);
    });

    it('records demand even if demand recording fails', async () => {
        vi.mocked(runTgxSearch).mockResolvedValue(MOCK_SEARCH_RESULT as any);

        const result: any = await service.search(SEARCH_PARAMS);

        expect(result.totalCount).toBe(MOCK_SEARCH_RESULT.totalCount);
    });
});

// ─── createPayment() ──────────────────────────────────────────────────────────

describe('HotelsService.createPayment()', () => {
    const BASE_PARAMS = {
        userId:       USER_ID,
        prebookId:    'TGX:b260901!~|c260905!~|d10000352!~|hUS',
        amount:       300,
        currency:     'USD',
        holderEmail:  'juan@example.com',
        propertyName: 'The Grand Hotel',
        roomName:     'Deluxe Room',
        checkIn:      '2026-09-01',
        checkOut:     '2026-09-05',
    };

    // The recorded supplier quote these payments charge from. Same currency as the
    // charge, so no FX is involved and the amount is taken as-is.
    beforeEach(() => {
        (service as any).repo.findPrebookQuote.mockResolvedValue({
            gross:      300,
            currency:   'USD',
            expires_at: new Date(Date.now() + 20 * 60_000),
        });
    });

    it('charges the recorded quote, not a tampered payload', async () => {
        vi.mocked(stripe.paymentIntents.create).mockResolvedValue({
            id: PI_ID, client_secret: 'cs_test_secret',
        } as any);

        // Browser claims the room costs 1 while the supplier quoted 300.
        await expect(service.createPayment({ ...BASE_PARAMS, amount: 1 }))
            .rejects.toMatchObject({ code: 'PRICE_CHANGED', status: 409 });

        expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    });

    it('refuses a prebookId with no recorded quote', async () => {
        (service as any).repo.findPrebookQuote.mockResolvedValue(null);

        await expect(service.createPayment(BASE_PARAMS))
            .rejects.toMatchObject({ code: 'QUOTE_NOT_FOUND', status: 409 });

        expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    });

    it('refuses an expired quote', async () => {
        (service as any).repo.findPrebookQuote.mockResolvedValue({
            gross:      300,
            currency:   'USD',
            expires_at: new Date(Date.now() - 1_000),
        });

        await expect(service.createPayment(BASE_PARAMS))
            .rejects.toMatchObject({ code: 'QUOTE_EXPIRED', status: 409 });

        expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
    });

    it('throws 400 for unsupported currency', async () => {
        await expect(service.createPayment({ ...BASE_PARAMS, currency: 'XYZ' }))
            .rejects.toMatchObject({ status: 400, code: 'UNSUPPORTED_CURRENCY' });
    });

    it('throws 400 for amount exceeding currency cap', async () => {
        await expect(service.createPayment({ ...BASE_PARAMS, amount: 999_999_999 }))
            .rejects.toMatchObject({ status: 400, code: 'INVALID_AMOUNT' });
    });

    it('throws 409 when user has overlapping booking at same property', async () => {
        vi.mocked(prisma.bookings.findFirst).mockResolvedValueOnce({
            booking_id: 'EXISTING-1',
            check_in:   new Date('2026-09-02'),
            check_out:  new Date('2026-09-06'),
        } as any);

        await expect(service.createPayment(BASE_PARAMS))
            .rejects.toMatchObject({ code: 'DUPLICATE_BOOKING' });
    });

    it('honors a markup-free quote after the live policy returns to enabled', async () => {
        (service as any).repo.findPrebookQuote.mockResolvedValue({
            gross: 300, currency: 'USD', expires_at: new Date(Date.now() + 60000), markup_enabled: false,
        });
        vi.mocked(stripe.paymentIntents.create).mockResolvedValue({ id: PI_ID, client_secret: 'test' } as any);
        await service.createPayment({ ...BASE_PARAMS, displayedTotal: 300 });
        expect(stripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({
            amount: 30000, metadata: expect.objectContaining({ markupAmount: '0', markupRate: '0' }),
        }), expect.anything());
    });

    it('charges the hotel rate on the server-derived base', async () => {
        vi.mocked(stripe.paymentIntents.create).mockResolvedValue({
            id:            PI_ID,
            client_secret: 'cs_test_secret',
        } as any);

        await service.createPayment(BASE_PARAMS);

        expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
            expect.objectContaining({
                currency:       'usd',
                capture_method: 'manual',
                amount:         32510,
                metadata:       expect.objectContaining({ userId: USER_ID, type: 'hotel' }),
            }),
            expect.objectContaining({ idempotencyKey: expect.stringContaining(`hotel-pi-${USER_ID}`) })
        );
    });

    it('charges a bundled hotel exactly the same as a standalone one', async () => {
        // Bundling was never a discount line — only a swap to a lower rate, funded out
        // of the hotel provision. It is still one Duffel order, one OTV booking and two
        // Stripe charges, so there is no cost saving to pass on (ADR-0036). The bundle
        // id survives in the metadata because it still links the two bookings.
        vi.mocked(stripe.paymentIntents.create).mockResolvedValue({
            id: PI_ID, client_secret: 'cs_test_secret',
        } as any);

        await service.createPayment({ ...BASE_PARAMS, bundleFlightId: 'FLT-123' });

        expect(stripe.paymentIntents.create).toHaveBeenCalledWith(
            expect.objectContaining({
                amount:   32510,
                metadata: expect.objectContaining({ type: 'hotel_bundle', bundleFlightId: 'FLT-123' }),
            }),
            expect.anything()
        );
    });

    it('returns success with clientSecret and paymentIntentId', async () => {
        vi.mocked(stripe.paymentIntents.create).mockResolvedValue({
            id:            PI_ID,
            client_secret: 'cs_test_secret',
        } as any);

        const result = await service.createPayment(BASE_PARAMS);

        expect(result.success).toBe(true);
        expect(result.data?.paymentIntentId).toBe(PI_ID);
        expect(result.data?.clientSecret).toBe('cs_test_secret');
    });
});

// ─── preBook() ────────────────────────────────────────────────────────────────

describe('HotelsService.preBook()', () => {
    it.each([
        [{ expectedTotal: 100 }, undefined],
        [{ expectedChargedTotal: 109.70 }, undefined],
        [{ expectedTotal: 95 }, 100],
        [{ expectedChargedTotal: 104 }, 109.70],
    ] as const)('compares each client against its corresponding stay total', async (expected, changed) => {
        const { getHotelProvider } = await import('@/lib/hotels/providers/factory');
        const provider = vi.spyOn(getHotelProvider(), 'prebook').mockResolvedValue({
            prebookRef: 'quote', price: { net: 100, gross: 100, currency: 'USD' },
            rooms: [], surcharges: [], cancellation: null,
        } as any);
        try {
            const quote = await service.preBook({ offerId: 'offer', currency: 'USD', ...expected });
            expect(quote.data.priceChange?.current).toBe(changed);
        } finally {
            provider.mockRestore();
        }
    });

    it('rejects non-TGX offerId', async () => {
        await expect(service.preBook({ offerId: 'LITEAPI:123' })).rejects.toThrow();
    });

    it('rejects malformed TGX token', async () => {
        await expect(service.preBook({ offerId: 'TGX:bad-token' })).rejects.toThrow();
    });
});

// ─── confirmBooking() ─────────────────────────────────────────────────────────

describe('HotelsService.confirmBooking()', () => {
    const BASE_PARAMS = {
        paymentIntentId: PI_ID,
        userId:          USER_ID,
        prebookId:       `TGX:${OPTION_REF}`,
        holder:          { firstName: 'Juan', lastName: 'dela Cruz', email: 'juan@example.com' },
        checkIn:         '2026-09-01',
        checkOut:        '2026-09-05',
    };

    function mockPI(overrides: Partial<{ status: string; metadata: any; amount: number; currency: string }> = {}) {
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({
            id:       PI_ID,
            status:   'requires_capture',
            amount:   12000,
            currency: 'usd',
            metadata: { userId: USER_ID },
            ...overrides,
        } as any);
    }

    it('throws 403 when userId does not match PI metadata', async () => {
        mockPI({ metadata: { userId: 'other-user' } });

        await expect(service.confirmBooking(BASE_PARAMS))
            .rejects.toMatchObject({ status: 403 });
    });

    it('throws 402 when PI status is not requires_capture', async () => {
        mockPI({ status: 'succeeded' });

        await expect(service.confirmBooking(BASE_PARAMS))
            .rejects.toMatchObject({ status: 402 });
    });

    it('calls bookTgx with quoteToken and holder details', async () => {
        mockPI();
        vi.mocked(bookTgx).mockResolvedValue({ status: 'confirmed', clientRef: BOOKING_REF, price: { gross: 120, net: 110, currency: 'USD' } } as any);
        vi.mocked(stripe.paymentIntents.capture).mockResolvedValue({} as any);
        vi.mocked(stripe.paymentIntents.update).mockResolvedValue({} as any);

        await service.confirmBooking(BASE_PARAMS);

        expect(bookTgx).toHaveBeenCalledWith(
            expect.objectContaining({
                quoteToken: OPTION_REF,
                holder: expect.objectContaining({ firstName: 'Juan', email: 'juan@example.com' }),
            })
        );
    });

    it('captures the Stripe payment after a successful booking, and reads the fee it cost', async () => {
        // The balance transaction only exists once the payment is captured, which is why
        // the expansion rides on the capture rather than on the earlier retrieve.
        mockPI();
        vi.mocked(bookTgx).mockResolvedValue({ status: 'confirmed', clientRef: BOOKING_REF, price: { gross: 120, net: 110, currency: 'USD' } } as any);
        vi.mocked(stripe.paymentIntents.capture).mockResolvedValue({
            latest_charge: {
                balance_transaction: { fee: 528, amount: 12000, net: 11472, currency: 'usd' },
                payment_method_details: { card: { country: 'PH' } },
            },
        } as any);
        vi.mocked(stripe.paymentIntents.update).mockResolvedValue({} as any);

        await service.confirmBooking(BASE_PARAMS);

        expect(stripe.paymentIntents.capture).toHaveBeenCalledWith(
            PI_ID,
            expect.objectContaining({ expand: ['latest_charge.balance_transaction'] }),
            // Keyed per booking, so a replayed capture returns the first rather than failing.
            { idempotencyKey: `hotel-capture-${BOOKING_REF}` },
        );
    });

    it('returns success with bookingId from bookTgx response', async () => {
        mockPI();
        vi.mocked(bookTgx).mockResolvedValue({ status: 'confirmed', clientRef: BOOKING_REF, price: { gross: 120, net: 110, currency: 'USD' } } as any);
        vi.mocked(stripe.paymentIntents.capture).mockResolvedValue({} as any);
        vi.mocked(stripe.paymentIntents.update).mockResolvedValue({} as any);

        const result = await service.confirmBooking(BASE_PARAMS);

        expect(result.success).toBe(true);
        expect(result.data?.bookingId).toBe(BOOKING_REF);
    });
});

// ─── cancelBooking() ──────────────────────────────────────────────────────────

describe('HotelsService.cancelBooking()', () => {
    const MOCK_BOOKING = {
        booking_id:       BOOKING_REF,
        user_id:          USER_ID,
        payment_intent_id: PI_ID,
        status:           'confirmed',
        provider:         'travelgatex',
        provider_metadata: { hotelCode: '10000352', supplierRef: 'SUP-REF' },
        property_name:    'The Grand Hotel',
        // What was paid. Cancellation refuses outright without it, since a share of an
        // unreadable amount is not something to hand back.
        total_price:      1000,
        currency:         'PHP',
        check_in:         new Date(Date.now() + 30 * 86_400_000),
    };

    function mockBookingRow(overrides: Partial<typeof MOCK_BOOKING> = {}) {
        vi.mocked(prisma.bookings.findFirst).mockResolvedValue({ ...MOCK_BOOKING, ...overrides } as any);
        vi.mocked(prisma.bookings.update).mockResolvedValue({} as any);
    }

    it('throws 404 when booking is not found', async () => {
        vi.mocked(prisma.bookings.findFirst).mockResolvedValue(null);

        await expect(service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID }))
            .rejects.toMatchObject({ status: 404 });
    });

    /**
     * The cancellation email is built downstream of the supplier cancel and the refund, and its
     * payload is assembled synchronously. A booking row with no `check_out` threw out of
     * `cancelBooking` from inside that argument list - after the room was released and the money
     * returned - so the caller saw a failure for something that had wholly succeeded, and the
     * obvious next move is to cancel again. Same shape as `notify.ts` and `propertyContact`.
     */
    it('cancels even when the row is too thin to build an email from', async () => {
        mockBookingRow({ check_in: undefined, check_out: undefined, holder_email: undefined } as never);
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as never);
        vi.mocked(stripe.paymentIntents.search).mockResolvedValue({ data: [] } as never);

        const out = await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID });

        expect(out.success).toBe(true);
        expect(vi.mocked(prisma.bookings.update)).toHaveBeenCalled();
    });

    it('throws 403 when userId does not own the booking', async () => {
        mockBookingRow({ user_id: 'other-user' });

        await expect(service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID }))
            .rejects.toMatchObject({ status: 403 });
    });

    it('calls cancelTgx with clientReference, hotelCode and supplierRef from metadata', async () => {
        mockBookingRow();
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'requires_capture', amount: 12000 } as any);
        vi.mocked(stripe.paymentIntents.cancel).mockResolvedValue({} as any);

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect(cancelTgx).toHaveBeenCalledWith(expect.objectContaining({
            clientReference: BOOKING_REF,
            hotelCode:       '10000352',
            supplierReference: 'SUP-REF',
        }));
    });

    it('returns success with bookingId and status', async () => {
        mockBookingRow();
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'requires_capture', amount: 12000 } as any);
        vi.mocked(stripe.paymentIntents.cancel).mockResolvedValue({} as any);

        const result = await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect(result.success).toBe(true);
        expect(result.data?.bookingId).toBe(BOOKING_REF);
    });

    it('cancels the PI when it is still requires_capture', async () => {
        mockBookingRow();
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'requires_capture', amount: 12000 } as any);
        vi.mocked(stripe.paymentIntents.cancel).mockResolvedValue({} as any);

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith(PI_ID, { cancellation_reason: 'requested_by_customer' });
        expect(stripe.refunds.create).not.toHaveBeenCalled();
    });

    /** Terms recorded at booking time; cancellation is judged against these. */
    const givePolicy = (policy: unknown) =>
        (service as any).repo.findPolicySnapshot.mockResolvedValue(policy);

    const freeCancellation = {
        policyType: 'free_cancellation' as const,
        freeCancelDeadline: new Date(Date.now() + 7 * 86_400_000),
        tiers: [],
    };

    it('refunds in full when the terms say free cancellation', async () => {
        mockBookingRow();
        givePolicy(freeCancellation);
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 12000 } as any);
        vi.mocked(stripe.refunds.create).mockResolvedValue({ id: 're_test', status: 'succeeded' } as any);

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect(stripe.refunds.create).toHaveBeenCalledWith(
            expect.objectContaining({ payment_intent: PI_ID, amount: 12000, reason: 'requested_by_customer' }),
            expect.objectContaining({ idempotencyKey: `hotel-refund-${BOOKING_REF}-12000` })
        );
        expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    });

    it('opens the refund in the log before Stripe is asked for it', async () => {
        // A crash between Stripe issuing the refund and the booking being updated must still
        // leave a row saying a refund was on its way. So the order matters, not just the calls.
        mockBookingRow();
        givePolicy(freeCancellation);
        const order: string[] = [];
        (service as any).repo.openRefund.mockImplementation(async () => { order.push('log'); return 'refund-log-1'; });
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 12000 } as any);
        vi.mocked(stripe.refunds.create).mockImplementation(async () => { order.push('stripe'); return { id: 're_test', status: 'succeeded' } as any; });

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect(order).toEqual(['log', 'stripe']);
        expect((service as any).repo.openRefund).toHaveBeenCalledWith(expect.objectContaining({
            bookingId: BOOKING_REF, userId: USER_ID, refundType: 'full_refund', requestedAmount: 1000, currency: 'PHP',
        }));
        expect((service as any).repo.closeRefund).toHaveBeenCalledWith('refund-log-1', {
            issued: true, approvedAmount: 1000, externalRef: 're_test',
        });
    });

    it('closes the log as failed, not processed, when Stripe refunds nothing', async () => {
        // v1 marked the row processed with the full amount approved whether or not a refund
        // was issued, so the log contradicted the booking on the one fact it exists to record.
        mockBookingRow();
        givePolicy(freeCancellation);
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 12000 } as any);
        vi.mocked(stripe.refunds.create).mockRejectedValue(new Error('card_declined'));

        const result = await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect((service as any).repo.closeRefund).toHaveBeenCalledWith('refund-log-1', {
            issued: false, reason: 'card_declined',
        });
        expect(result.data.status).toBe('cancelled_refund_failed');
    });

    it('opens no refund when the terms return nothing', async () => {
        mockBookingRow();
        givePolicy({ policyType: 'non_refundable', freeCancelDeadline: null, tiers: [] });
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 12000 } as any);

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect((service as any).repo.openRefund).not.toHaveBeenCalled();
    });

    it('refunds nothing on a non-refundable rate', async () => {
        // The bug this replaced: pi.amount went back regardless, so the guest was made
        // whole out of our own pocket while the supplier still charged for the room.
        mockBookingRow();
        givePolicy({ policyType: 'non_refundable', freeCancelDeadline: null, tiers: [] });
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 12000 } as any);

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect(stripe.refunds.create).not.toHaveBeenCalled();
    });

    it('refunds nothing when no terms were ever recorded', async () => {
        mockBookingRow();
        givePolicy(null);
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 12000 } as any);

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect(stripe.refunds.create).not.toHaveBeenCalled();
    });

    it('scales the refund to the penalty in force', async () => {
        // A 250 penalty against a 1000 booking leaves 75% of whatever was charged.
        mockBookingRow({ total_price: 1000, currency: 'PHP' } as never);
        givePolicy({
            policyType: 'tiered',
            freeCancelDeadline: new Date(Date.now() - 86_400_000),
            tiers: [{
                // Started three days ago: a deadline is when the penalty begins, so a future one
                // would mean the guest is still inside the free window (ADR-0023).
                cancelDeadline: new Date(Date.now() - 3 * 86_400_000),
                penaltyAmount: 250, penaltyType: 'fixed', currency: 'PHP', tierOrder: 0,
            }],
        });
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 12000 } as any);
        vi.mocked(stripe.refunds.create).mockResolvedValue({ id: 're_test', status: 'succeeded' } as any);

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect(stripe.refunds.create).toHaveBeenCalledWith(
            expect.objectContaining({ amount: 9000 }),
            expect.anything(),
        );
    });

    it('does not touch Stripe when no PI is found anywhere', async () => {
        mockBookingRow({ payment_intent_id: undefined });
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.search).mockResolvedValue({ data: [] } as any);

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID });

        expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
        expect(stripe.refunds.create).not.toHaveBeenCalled();
    });

    it('updates booking status in DB after cancel', async () => {
        mockBookingRow();
        givePolicy(freeCancellation);
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 12000 } as any);
        vi.mocked(stripe.refunds.create).mockResolvedValue({ id: 're_test', status: 'succeeded' } as any);

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: USER_ID, paymentIntentId: PI_ID });

        expect(prisma.bookings.update).toHaveBeenCalledWith(expect.objectContaining({
            where: { booking_id: BOOKING_REF },
            data:  expect.objectContaining({ status: 'cancelled_refunded' }),
        }));
    });
});

describe('HotelsService.createPayment() — the reference the browser can ask about', () => {
    it('returns the booking reference, so a lost confirm response can still be followed up', async () => {
        vi.mocked((service as any).repo.findPrebookQuote).mockResolvedValue({
            gross: 300, currency: 'USD', expires_at: new Date(Date.now() + 600_000),
        });
        vi.mocked(stripe.paymentIntents.create).mockResolvedValue({ id: 'pi_new', client_secret: 'cs_new' } as any);

        const out: any = await service.createPayment({
            userId: USER_ID, prebookId: 'TGX:b260901!~|c260905!~|d10000352!~|hUS', amount: 300, currency: 'USD',
        });

        expect(out.data.bookingReference).toMatch(/^(CG|GG)-[0-9A-HJKMNP-TV-Z]{6}$/);
        const metadata = vi.mocked(stripe.paymentIntents.create).mock.calls[0][0].metadata as Record<string, string>;
        expect(out.data.bookingReference).toBe(metadata.bookingReference);
    });
});

// ─── featuredStayByCity() ─────────────────────────────────────────────────────

/**
 * The landing page's Walk shows one promoted stay per destination. The rules below are
 * the ones that make the card honest: a real price, a real address where we have one,
 * and nothing at all rather than an invented stay. See ADR 0005 in app-v2.
 */
describe('HotelsService.featuredStayByCity()', () => {
    const DEAL = {
        name: 'Myeongdong Stay', location: 'Jung-gu, Seoul', destination: 'Seoul',
        country_code: 'KR', price: '4200.50', currency: 'PHP', stars: 4, rating: '8.6',
        image_url: 'https://cdn.test/deal.jpg', badge: 'Free cancel', discount_tag: '',
        hotel_code: 'H-1', lat: '37.5638', lng: '126.9820',
        last_refreshed_at: new Date('2026-10-20T00:00:00Z'), updated_at: null,
    };

    it('returns null when the destination has no promoted stay', async () => {
        (service as any).repo.findFeaturedDealByCity.mockResolvedValue(null);
        expect(await service.featuredStayByCity('Seoul', 'KR')).toBeNull();
    });

    it('returns null for an empty city rather than querying', async () => {
        expect(await service.featuredStayByCity('  ')).toBeNull();
        expect((service as any).repo.findFeaturedDealByCity).not.toHaveBeenCalled();
    });

    it('builds the card from the deal alone when no content row exists', async () => {
        (service as any).repo.findFeaturedDealByCity.mockResolvedValue(DEAL);
        (service as any).repo.findHotelContent.mockResolvedValue(null);

        const stay = await service.featuredStayByCity('Seoul', 'KR');

        expect(stay).toMatchObject({
            hotelCode: 'H-1', name: 'Myeongdong Stay', city: 'Seoul',
            price: 4200.5, currency: 'PHP', stars: 4, rating: 8.6, badge: 'Free cancel',
            location: 'Jung-gu, Seoul', lat: 37.5638, lng: 126.982,
        });
        // Decimal columns must reach the client as numbers, not Prisma Decimals or strings.
        expect(typeof stay!.price).toBe('number');
        expect(typeof stay!.rating).toBe('number');
    });

    it('fills address and extra images from content, without duplicating the deal image', async () => {
        (service as any).repo.findFeaturedDealByCity.mockResolvedValue({ ...DEAL, location: '', lat: null, lng: null });
        (service as any).repo.findHotelContent.mockResolvedValue({
            address: '64 Namdaemun-ro', city: 'Seoul', country: 'KR', star_rating: 3,
            images: ['https://cdn.test/deal.jpg', 'https://cdn.test/b.jpg'],
            lat: 37.5, lng: 127.0,
        });

        const stay = await service.featuredStayByCity('Seoul', 'KR');

        expect(stay!.location).toBe('64 Namdaemun-ro');
        expect(stay!.lat).toBe(37.5);
        // The deal image appears once, not twice, and leads.
        expect(stay!.images).toEqual(['https://cdn.test/deal.jpg', 'https://cdn.test/b.jpg']);
        // The deal's own star rating still wins over the catalog's.
        expect(stay!.stars).toBe(4);
    });

    it('does not look up content for a deal with no hotel_code', async () => {
        (service as any).repo.findFeaturedDealByCity.mockResolvedValue({ ...DEAL, hotel_code: '' });
        const stay = await service.featuredStayByCity('Seoul');
        expect((service as any).repo.findHotelContent).not.toHaveBeenCalled();
        expect(stay!.name).toBe('Myeongdong Stay');
    });

    it('still returns the card when the content lookup fails', async () => {
        (service as any).repo.findFeaturedDealByCity.mockResolvedValue(DEAL);
        (service as any).repo.findHotelContent.mockRejectedValue(new Error('db down'));
        const stay = await service.featuredStayByCity('Seoul', 'KR');
        expect(stay!.name).toBe('Myeongdong Stay');
    });
});


// ─── cancelBooking(), by the team ─────────────────────────────────────────────
//
// ADR-0004: there is one cancellation path per product and the team travels it. These tests exist
// to stop a second one growing — if someone adds an admin-only cancel service, the behaviours
// below are what it would have to reproduce, and that is the argument for not adding one.

describe('HotelsService.cancelBooking() as an admin', () => {
    const OWNER_ID = 'the-customer';
    const ADMIN = { id: 'admin-1', email: 'agent@cheapestgo.com' };

    const MOCK_BOOKING = {
        booking_id:        BOOKING_REF,
        user_id:           OWNER_ID,
        payment_intent_id: PI_ID,
        status:            'confirmed',
        provider:          'travelgatex',
        provider_metadata: { hotelCode: '10000352', supplierRef: 'SUP-REF' },
        property_name:     'The Grand Hotel',
        total_price:       1000,
        currency:          'PHP',
        check_in:          new Date(Date.now() + 30 * 86_400_000),
    };

    const mockBookingRow = (overrides: Partial<typeof MOCK_BOOKING> = {}) => {
        vi.mocked(prisma.bookings.findFirst).mockResolvedValue({ ...MOCK_BOOKING, ...overrides } as any);
        vi.mocked(prisma.bookings.update).mockResolvedValue({} as any);
    };

    /** Terms that keep half as a penalty, so an override has something visible to override. */
    const halfBack = {
        policyType: 'tiered' as const,
        freeCancelDeadline: new Date(Date.now() - 86_400_000),
        tiers: [{
            // Already begun. A deadline in the future has not started, and the booking would be
            // free to cancel — which is a different test.
            cancelDeadline: new Date(Date.now() - 86_400_000),
            penaltyAmount:  50,
            penaltyType:    'percent',
            tierOrder:      1,
        }],
    };

    const settleCleanly = () => {
        vi.mocked(cancelTgx).mockResolvedValue({ status: 'CANCELLED' } as any);
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded', amount: 100_000 } as any);
        vi.mocked(stripe.refunds.create).mockResolvedValue({ id: 're_admin', status: 'succeeded' } as any);
    };

    it('lets the team cancel a booking they do not own', async () => {
        mockBookingRow();
        settleCleanly();

        const result = await service.cancelBooking({
            bookingRef: BOOKING_REF, userId: 'not-the-owner', paymentIntentId: PI_ID, admin: ADMIN,
        });

        expect(result.success).toBe(true);
    });

    /** The bypass is for the team, not for anybody who omits an id. */
    it('still refuses a customer who does not own the booking', async () => {
        mockBookingRow();

        await expect(service.cancelBooking({ bookingRef: BOOKING_REF, userId: 'someone-else' }))
            .rejects.toMatchObject({ status: 403 });
    });

    /**
     * The decision ADR-0004 turns on. Golf refunds in full whatever the deadline says, which is
     * right for a tee time the course resells. A hotel room is billed to us either way, so the
     * policy binds the team until somebody deliberately says otherwise.
     */
    it('applies the policy by default, exactly as it would for the customer', async () => {
        mockBookingRow();
        (service as any).repo.findPolicySnapshot.mockResolvedValue(halfBack);
        settleCleanly();

        await service.cancelBooking({
            bookingRef: BOOKING_REF, userId: OWNER_ID, paymentIntentId: PI_ID, admin: ADMIN,
        });

        expect(stripe.refunds.create).toHaveBeenCalledWith(
            expect.objectContaining({ amount: 50_000 }),
            expect.anything(),
        );
    });

    it('returns the whole charge when the override is ticked', async () => {
        mockBookingRow();
        (service as any).repo.findPolicySnapshot.mockResolvedValue(halfBack);
        settleCleanly();

        await service.cancelBooking({
            bookingRef: BOOKING_REF, userId: OWNER_ID, paymentIntentId: PI_ID,
            admin: { ...ADMIN, refundInFull: true, reason: 'supplier double-charged us' },
        });

        expect(stripe.refunds.create).toHaveBeenCalledWith(
            expect.objectContaining({ amount: 100_000 }),
            expect.anything(),
        );
    });

    /**
     * On a non-refundable stay the supplier still bills us, so an override is a loss somebody
     * chose to take. It has to read like a decision afterwards, not like a bug.
     */
    it('records the override against the admin, with what the policy would have given', async () => {
        mockBookingRow();
        (service as any).repo.findPolicySnapshot.mockResolvedValue(halfBack);
        settleCleanly();

        await service.cancelBooking({
            bookingRef: BOOKING_REF, userId: OWNER_ID, paymentIntentId: PI_ID,
            admin: { ...ADMIN, refundInFull: true, reason: 'supplier double-charged us' },
        });

        const logged = (service as any).repo.openRefund.mock.calls[0][0];
        expect(logged.refundType).toBe('admin_override');
        expect(logged.requestedBy).toBe('agent@cheapestgo.com');
        expect(logged.reason).toContain('agent@cheapestgo.com');
        expect(logged.reason).toContain('supplier double-charged us');
        // The figure the terms wanted, so the size of the goodwill is legible.
        expect(logged.reason).toContain('500');
    });

    /** The refund belongs to the traveller. Writing the admin's id here would corrupt the row. */
    it('logs the refund against the booking owner, never the admin', async () => {
        mockBookingRow();
        (service as any).repo.findPolicySnapshot.mockResolvedValue(halfBack);
        settleCleanly();

        await service.cancelBooking({
            bookingRef: BOOKING_REF, userId: 'not-the-owner', paymentIntentId: PI_ID, admin: ADMIN,
        });

        expect((service as any).repo.openRefund).toHaveBeenCalledWith(expect.objectContaining({
            userId: OWNER_ID,
        }));
    });

    /** A customer's own cancellation must not start claiming a member of staff asked for it. */
    it('leaves requestedBy null when the customer cancels', async () => {
        mockBookingRow();
        (service as any).repo.findPolicySnapshot.mockResolvedValue(halfBack);
        settleCleanly();

        await service.cancelBooking({ bookingRef: BOOKING_REF, userId: OWNER_ID, paymentIntentId: PI_ID });

        expect((service as any).repo.openRefund).toHaveBeenCalledWith(expect.objectContaining({
            requestedBy: null,
        }));
    });

    /**
     * An override returns more money; it does not make the supplier agree. The order is still
     * supplier-first, because refunding a guest whose room the supplier still holds costs us the
     * room (ADR-0023).
     */
    it('does not refund at all when the supplier refuses, override or not', async () => {
        mockBookingRow();
        (service as any).repo.findPolicySnapshot.mockResolvedValue(halfBack);
        // A refusal, not an unknown outcome: only a supplier that says no outright leaves the
        // booking untouched. Anything ambiguous is a 502, because the room may already be gone.
        vi.mocked(cancelTgx).mockRejectedValue(
            new HotelProviderError('REJECTED', 'Cancellation not permitted', { provider: 'travelgatex' }),
        );

        await expect(service.cancelBooking({
            bookingRef: BOOKING_REF, userId: OWNER_ID, paymentIntentId: PI_ID,
            admin: { ...ADMIN, refundInFull: true },
        })).rejects.toMatchObject({ status: 409 });

        expect(stripe.refunds.create).not.toHaveBeenCalled();
    });
});


it.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('follows a hotel search through real HTTP routes, payment creation, confirmation and a later signed callback', async () => {
    const { default: express } = await import('express');

    const { randomUUID } = await import('node:crypto');
    const { default: Stripe } = await import('stripe');
    const { instrumentRequests, completedRequests, requestContext } = await import('@/lib/observability/request');
    const { startWorkflows } = await import('@/lib/observability/workflow');
    const { supplierEvents, supplierFetch, supplierJson } = await import('@/lib/observability/suppliers');
    const { getHotelProvider } = await import('@/lib/hotels/providers/factory');
    const { HotelsRepository } = await import('@/repositories/hotels.repository');
    const { config } = await import('@/config');
    const sdk = new Stripe('sk_test_local'), signingSecret = 'whsec_local_fixture';
    Object.assign(config, { STRIPE_WEBHOOK_SECRET: signingSecret });
    Object.assign(stripe, { webhooks: sdk.webhooks });
    Object.assign(prisma, { stripe_processed_events: { create: vi.fn().mockResolvedValue({}), updateMany: vi.fn().mockResolvedValue({}) } });
    Object.assign(prisma.bookings, { updateMany: vi.fn().mockResolvedValue({ count: 1 }) });
    vi.doMock('@/middleware/auth.middleware', () => ({ requireAuth: (req: any, _res: unknown, next: () => void) => { req.user = { sub: USER_ID }; next(); } }));
    const { default: hotels } = await import('@/routes/hotels.route');
    const { default: hooks } = await import('@/routes/webhooks.route');
    const flow = randomUUID(), paymentId = 'pi_fixture_' + randomUUID(), prebook = 'TGX:' + OPTION_REF;
    const dates = { checkIn: '2031-09-01', checkOut: '2031-09-05' }, price = { net: 300, gross: 300, currency: 'USD' };
    const quote = vi.spyOn(getHotelProvider(), 'prebook').mockResolvedValue({ prebookRef: prebook, price, ...dates, surcharges: [], rooms: [], cancellation: null } as any);
    for (const repo of vi.mocked(HotelsRepository).mock.instances) vi.mocked(repo.findPrebookQuote).mockResolvedValue({ ...price, expires_at: new Date(Date.now() + 60000) } as any);
    vi.mocked(stripe.paymentIntents.create).mockResolvedValue({ id: paymentId, client_secret: 'fixture' } as any);
    vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ id: paymentId, status: 'requires_capture', amount: 32510, currency: 'usd', metadata: { userId: USER_ID } } as any);
    vi.mocked(stripe.paymentIntents.capture).mockResolvedValue({} as any);
    vi.mocked(stripe.paymentIntents.update).mockResolvedValue({} as any);
    vi.mocked(bookTgx).mockResolvedValue({ status: 'confirmed', clientRef: BOOKING_REF, price } as any);
    const api = express();
    api.use(instrumentRequests([['/api/v2/hotels', hotels], ['/api/v2/webhooks', hooks]]));
    api.use('/api/v2/webhooks', hooks);
    api.use('/api/v2/hotels', express.json(), hotels);
    api.post('/supplier-fixture', (_req, res) => res.json({ data: { hotelX: { search: { options: [{ offerId: 'offer', price: 75, currency: 'USD' }] } } } }));
    const server = api.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as import('net').AddressInfo).port}`;
    vi.mocked(runTgxSearch).mockImplementationOnce(async () => {
        const res = await supplierFetch('travelgatex', 'search', base + '/supplier-fixture', { method: 'POST' });
        const json = await supplierJson(res);
        return { data: json.data.hotelX.search.options, totalCount: 1 } as any;
    });
    const completed: any[] = [], attempts: any[] = [], stages: any[] = [];
    const onRequest = (e: unknown) => { completed.push(e); };
    const onSupplier = (e: unknown) => { attempts.push({ e, flow: requestContext.getStore()?.workflowId }); };
    const output: Parameters<typeof startWorkflows>[0] = e => stages.push({ stage: e.stage, outcome: e.outcome, flow: e.context.workflowId });
    const dropped = vi.fn();
    let worker = startWorkflows(output, dropped, process.env.STAFF_AUTH_TEST_DATABASE_URL!);
    completedRequests.subscribe(onRequest); supplierEvents.subscribe(onSupplier);
    try {
        const post = async (path: string, body: object) => {
            const res = await fetch(base + '/api/v2/hotels/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workflow-ID': flow }, body: JSON.stringify(body) });
            const text = await res.text();
            expect(res.status, text).toBe(200);
            return JSON.parse(text);
        };
        const search = await post('search', { destination: 'Bangkok', ...dates });
        const offer = search.data[0];
        expect(offer.retail).toMatchObject({ total: 325.10, currency: 'USD' });
        const selected = await post('prebook', { offerId: offer.offerId, expectedChargedTotal: offer.retail.total });
        expect(selected.data.priceChange).toBeUndefined();
        expect(selected.data.display.chargedTotal).toBe(offer.retail.total);
        const payment = await post('create-payment', { prebookId: selected.data.prebookId, amount: selected.data.display.total,
            displayedTotal: selected.data.display.chargedTotal, currency: 'USD' });
        expect(payment.data.chargedTotal).toBe(offer.retail.total);
        expect(stripe.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 32510 }), expect.anything());
        const confirmation = await post('confirm', { paymentIntentId: payment.data.paymentIntentId, prebookId: selected.data.prebookId,
            holder: { firstName: 'Test', lastName: 'Guest', email: 'fixture@example.invalid' }, ...dates });
        expect(confirmation.success).toBe(true);
        await worker.close();
        worker = startWorkflows(output, dropped, process.env.STAFF_AUTH_TEST_DATABASE_URL!);
        const payload = JSON.stringify({ id: 'evt_fixture', type: 'payment_intent.succeeded', data: { object: { id: paymentId } } });
        const sig = sdk.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
        const callback = await fetch(base + '/api/v2/webhooks/stripe', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig }, body: payload });
        expect(await callback.json()).toEqual({ received: true });
        await worker.drain();
        for (const route of ['search', 'prebook', 'create-payment', 'confirm']) expect(completed).toContainEqual(expect.objectContaining({ context: expect.objectContaining({ route: '/api/v2/hotels/' + route, workflowId: flow }) }));
        expect(attempts).toContainEqual({ flow, e: expect.objectContaining({ business: 'success', phase: 'result' }) });
        expect(stages).toEqual([{ stage: 'booking', outcome: 'started', flow }, { stage: 'confirmation', outcome: 'succeeded', flow },
            { stage: 'webhook', outcome: 'received', flow }, { stage: 'payment', outcome: 'succeeded', flow }]);
        expect(dropped).not.toHaveBeenCalled();
    } finally {
        completedRequests.unsubscribe(onRequest); supplierEvents.unsubscribe(onSupplier);
        await worker.close(); quote.mockRestore(); server.closeAllConnections(); server.close();
    }
});
