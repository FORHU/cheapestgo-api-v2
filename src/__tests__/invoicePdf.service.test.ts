import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
    bookings: { findUnique: vi.fn() },
    flight_bookings: { findUnique: vi.fn() },
    hotel_content: { findUnique: vi.fn() },
}));
const pdf = vi.hoisted(() => ({
    renderToBuffer: vi.fn(),
    document: vi.fn((props: unknown) => ({ props })),
}));

vi.mock('@/lib/prisma', () => ({ prisma: db }));
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: pdf.renderToBuffer }));
vi.mock('@/components/InvoicePdfDocument', () => ({ InvoicePdfDocument: pdf.document }));

import { createBookingInvoicePdf, createGolfReceiptPdf } from '@/services/invoicePdf.service';
import type { GolfBooking } from '@/repositories/golfBookings.repository';
import type { InvoicePdfProps } from '@/components/InvoicePdfDocument';

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    vi.stubEnv('BRAND_NAME', 'CheapestGo');
    pdf.renderToBuffer.mockResolvedValue(Buffer.from('%PDF'));
});

describe('createBookingInvoicePdf', () => {
    it('renders the hotel reservation with the amount actually charged', async () => {
        db.bookings.findUnique.mockResolvedValue({
            id: '11111111-2222-3333-4444-555555555555',
            created_at: new Date('2026-11-18T12:00:00Z'),
            currency: 'PHP',
            charged_price: 12500,
            total_price: 13000,
            holder_first_name: 'Ana',
            holder_last_name: 'Cruz',
            holder_email: 'ana@example.test',
            property_name: 'Hotel Naru',
            room_name: 'Deluxe Twin',
            booking_id: 'FORHU-123-ABC',
            source_brand: 'AirangGo',
            provider_metadata: { hotelCode: 'hotel-naru' },
            check_in: new Date('2026-12-01T00:00:00Z'),
            check_out: new Date('2026-12-04T00:00:00Z'),
            guests_adults: 2,
            guests_children: 0,
        });

        db.hotel_content.findUnique.mockResolvedValue({ images: ['https://cdn.worldota.net/t/{size}/naru.jpg'] });
        const result = await createBookingInvoicePdf('11111111-2222-3333-4444-555555555555', 'hotel');
        const props = pdf.document.mock.calls[0][0] as InvoicePdfProps;

        expect(result).toMatchObject({
            filename: 'AirangGo-Receipt-INV-11111111.pdf',
            buffer: Buffer.from('%PDF'),
        });
        expect(db.hotel_content.findUnique).toHaveBeenCalledWith({ where: { hotel_id: 'hotel-naru' }, select: { images: true } });
        expect(fetch).toHaveBeenCalledWith(new URL('https://cdn.worldota.net/t/640x400/naru.jpg'), expect.anything());
        expect(props).toMatchObject({
            brand: 'AirangGo',
            billedTo: { name: 'Ana Cruz', email: 'ana@example.test' },
            bookingRef: 'FORHU-123-ABC',
            hotelDetails: { propertyName: 'Hotel Naru', nights: 3 },
            formattedTotal: '₱12,500.00',
        });
    });

    it('renders the flight itinerary and passengers with the charged currency and contact', async () => {
        db.flight_bookings.findUnique.mockResolvedValue({
            id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            created_at: new Date('2026-11-18T12:00:00Z'),
            confirmed_currency: 'PHP',
            payment_currency: 'USD',
            currency: 'USD',
            charged_price: 41230.5,
            confirmed_price: 42000,
            total_price: 50000,
            provider: 'duffel',
            pnr: 'JZRWME',
            trip_type: 'round-trip',
            booking_sessions: { contact: { email: 'ana@example.test' } },
            flight_segments: [{
                airline: 'PAL',
                flight_number: 'PR 424',
                origin: 'MNL',
                destination: 'ICN',
                departure: new Date('2026-12-01T08:15:00Z'),
            }],
            passengers: [{
                first_name: 'Ana',
                last_name: 'Cruz',
                type: 'ADT',
                ticket_number: '0791234567890',
            }],
        });

        await createBookingInvoicePdf('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'flight');
        const props = pdf.document.mock.calls[0][0] as InvoicePdfProps;

        expect(props).toMatchObject({
            billedTo: { name: 'Ana Cruz', email: 'ana@example.test' },
            bookingRef: 'JZRWME',
            flightDetails: {
                segments: [{ airline: 'PAL PR 424', route: 'MNL → ICN' }],
                passengers: [{ name: 'Ana Cruz', ticketNumber: '0791234567890' }],
            },
            formattedTotal: '₱41,230.50',
        });
    });

    it('returns null when the requested booking does not exist', async () => {
        db.bookings.findUnique.mockResolvedValue(null);

        await expect(createBookingInvoicePdf('missing-id', 'hotel')).resolves.toBeNull();
        expect(pdf.renderToBuffer).not.toHaveBeenCalled();
    });
});

describe('createGolfReceiptPdf', () => {
    const golf = (over: Partial<GolfBooking> = {}): GolfBooking => ({
        id: 'b-1', reference: 'CG-ABC123', userId: 'u-1', courseId: 'c-1', teeTimeId: 't-1', players: 2,
        leadName: 'Pat Golfer', contactEmail: 'pat@example.com', contactPhone: '+63 917 123 4567', playerNames: ['Sam Golfer'],
        courseCurrency: 'THB', pricePerPlayer: 3000, currency: 'USD', fxRate: 0.03, greenFee: 180, extrasTotal: 26.46,
        extras: [{ code: 'caddie', quantity: 2, unitPrice: 450, total: 26.46 }], serviceFee: 0.74, total: 207.2,
        paymentIntentId: 'pi_1', status: 'confirmed', holdExpiresAt: '2026-12-28T09:19:00Z', requestedAt: '2026-12-28T09:04:00Z',
        decideBy: '2026-12-30T09:04:00Z', confirmedAt: '2026-12-29T02:00:00Z', closedAt: null, closeReason: null,
        freeCancelUntil: '2027-01-12T23:00:00Z', refundAmount: 0, createdAt: '2026-12-28T09:04:00Z', startsAt: '2027-01-13T23:00:00Z',
        course: { slug: 'andaman', name: 'Andaman Coast Golf Club', city: 'Phuket', country: 'Thailand', timezone: 'Asia/Bangkok', imageUrl: null, address: '1 Coast Road' },
        ...over,
    });

    it('gives a confirmed booking a paid receipt with every line of the price, on the course clock', async () => {
        const result = await createGolfReceiptPdf(golf());
        const props = pdf.document.mock.calls[0][0] as InvoicePdfProps;
        expect(result?.filename).toMatch(/-Receipt-INV-CG-ABC123\.pdf$/);
        expect(props).toMatchObject({
            paymentState: 'paid', bookingRef: 'CG-ABC123', currencyCode: 'USD', formattedTotal: '$207.20',
            billedTo: { name: 'Pat Golfer', email: 'pat@example.com' },
            golfDetails: {
                courseName: 'Andaman Coast Golf Club', place: '1 Coast Road · Phuket, Thailand',
                teeTime: 'Thu, 14 Jan 2027, 6:00 AM (Phuket time)', players: '2 players: Pat Golfer, Sam Golfer',
            },
            lines: [
                { label: 'Green fees', amount: '$180.00' },
                { label: 'Caddie × 2', amount: '$26.46' },
                { label: 'Service fee', amount: '$0.74' },
            ],
        });
        expect(props.paidOn).toBeTruthy();
    });

    it('marks a cancelled and refunded booking as refunded, for the amount that went back', async () => {
        await createGolfReceiptPdf(golf({ status: 'cancelled', closeReason: 'cancelled_by_customer', refundAmount: 207.2 }));
        expect(pdf.document.mock.calls[0][0]).toMatchObject({ paymentState: 'refunded', formattedTotal: '$207.20' });
    });

    it.each([
        ['a hold', { status: 'held' as const }],
        ['a request still with the course', { status: 'requested' as const, confirmedAt: null }],
        ['a declined request', { status: 'declined' as const, confirmedAt: null }],
        ['a request cancelled before it was charged', { status: 'cancelled' as const, confirmedAt: null, refundAmount: 0 }],
    ])('gives no receipt for %s, because nothing was paid', async (_what, over) => {
        expect(await createGolfReceiptPdf(golf(over))).toBeNull();
        expect(pdf.renderToBuffer).not.toHaveBeenCalled();
    });
});
