import { renderToBuffer } from '@react-pdf/renderer';
import { InvoicePdfDocument, type InvoicePdfProps, type PaymentState } from '@/components/InvoicePdfDocument';
import { receiptBrand, airlineLogoUrl } from '@/lib/receipts/artwork';
import { bookedHotelPhoto, pdfImage } from '@/lib/receipts/bookingPhotos';
import { documentText } from '@/lib/i18n/t';
import { prisma } from '@/lib/prisma';
import { EXTRA_NAMES_EN } from '@/lib/golf/extras';
import { when } from '@/lib/golf/emailParts';
import { courseClock, golfReceiptState } from '@/lib/golf/receipt';
import type { GolfBooking } from '@/repositories/golfBookings.repository';

export type InvoiceBookingType = 'hotel' | 'flight';

export interface BookingInvoicePdf {
    buffer: Buffer;
    filename: string;
}

/** Intl tags for the locales the document catalogue covers. */
const INTL: Record<string, string> = { en: 'en-US', ko: 'ko-KR', ja: 'ja-JP', zh: 'zh-CN' };
const intlTag = (locale?: string | null) => (locale && INTL[locale]) || INTL.en;

function formatCurrency(amount: number, currency: string, locale?: string | null): string {
    try {
        return new Intl.NumberFormat(intlTag(locale), { style: 'currency', currency }).format(amount);
    } catch {
        return `${currency} ${amount.toFixed(2)}`;
    }
}

function formatDate(value: Date | string, locale?: string | null): string {
    return new Date(value).toLocaleDateString(intlTag(locale), {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'UTC',
    });
}

/**
 * What the stamp on a receipt is allowed to claim.
 *
 * Read from the booking's own status rather than assumed. A receipt is a financial record:
 * stamping PAID on a refunded booking hands the customer a document for money they no longer
 * spent, and the email that carries it calls it something to put on an expense claim.
 *
 * Unknown statuses fall to `unpaid`, which is the safe direction - a receipt that understates
 * is a support question, one that overstates is a false record.
 */
export function paymentStateFor(status: string | null | undefined): PaymentState {
    const s = String(status ?? '').toLowerCase();
    if (s.includes('refund')) return s.includes('failed') ? 'cancelled' : 'refunded';
    if (s.includes('cancel')) return 'cancelled';
    if (s === 'confirmed' || s === 'ticketed' || s === 'completed' || s === 'paid') return 'paid';
    return 'unpaid';
}

/**
 * When the money actually moved, as opposed to when the booking was made.
 *
 * The receipt printed the booking date under 'Issued' and nothing else, so CG-EK8YNF's said
 * 3 December for a payment captured on the 10th. Never throws: a receipt without a payment
 * date is still a receipt, and this runs on a document render, not a money path.
 */
async function capturedAt(paymentIntentId: string | null | undefined, locale?: string | null): Promise<string | null> {
    if (!paymentIntentId) return null;
    try {
        const row = await prisma.hotel_booking_payments.findUnique({
            where:  { payment_intent_id: paymentIntentId },
            select: { captured_at: true },
        });
        return row?.captured_at ? formatDate(row.captured_at, locale) : null;
    } catch (err: any) {
        console.error('[invoice] could not read the capture date:', err?.message);
        return null;
    }
}

/**
 * What the total is made of, when we can actually say.
 *
 * Emitted only when there is a real split to show. A single line that merely restates the
 * total is noise, and inventing a tax line we do not compute would be worse than silence.
 */
function totalLines(total: number, markup: number, discount: number, currency: string, locale?: string | null) {
    if (!(markup > 0) && !(discount > 0)) return undefined;
    const t = documentText(locale);
    const lines = [{ label: t('receipt.accommodation'), amount: formatCurrency(total + discount - markup, currency, locale) }];
    if (markup > 0)   lines.push({ label: t('receipt.serviceFee'), amount: formatCurrency(markup, currency, locale) });
    if (discount > 0) lines.push({ label: t('receipt.discount'),   amount: '-' + formatCurrency(discount, currency, locale) });
    return lines;
}

function calculateNights(checkIn: Date, checkOut: Date): number {
    return Math.max(0, Math.round((checkOut.getTime() - checkIn.getTime()) / 86_400_000));
}

async function renderPdf(props: InvoicePdfProps): Promise<BookingInvoicePdf> {
    const buffer = await renderToBuffer(InvoicePdfDocument(props));
    const invoiceNumber = props.invoiceNumber;
    const brand = receiptBrand(props.brand);
    return { buffer, filename: `${brand}-Receipt-${invoiceNumber}.pdf` };
}

export async function createBookingInvoicePdf(
    id: string,
    type: InvoiceBookingType,
): Promise<BookingInvoicePdf | null> {
    if (type === 'hotel') {
        const booking = await prisma.bookings.findUnique({ where: { id } });
        if (!booking) return null;

        const currency = booking.currency || 'PHP';
        const totalPaid = Number(booking.charged_price ?? booking.total_price ?? 0);
        const invoiceNumber = `INV-${booking.id.slice(0, 8).toUpperCase()}`;
        // The language the guest booked in; their receipt is written in it (#247, #249).
        const locale = booking.locale;
        const issuedDate = booking.created_at ? formatDate(booking.created_at, locale) : 'Not recorded';
        const markup   = Number((booking.provider_metadata as { markupAmount?: number } | null)?.markupAmount ?? 0);
        const discount = Number(booking.discount_amount ?? 0);
        const hotelCode = (booking.provider_metadata as { hotelCode?: string } | null)?.hotelCode ?? booking.hotel_id;
        const photo = await pdfImage(await bookedHotelPhoto(booking.property_image, hotelCode));
        return renderPdf({
            brand: booking.source_brand,
            invoiceNumber,
            issuedDate,
            billedTo: {
                name: `${booking.holder_first_name || ''} ${booking.holder_last_name || ''}`.trim(),
                email: booking.holder_email || '',
            },
            isHotel: true,
            hotelDetails: {
                photo,
                propertyName: booking.property_name || '',
                roomName: booking.room_name || '',
                dates: `${booking.check_in ? formatDate(booking.check_in, locale) : ''} – ${booking.check_out ? formatDate(booking.check_out, locale) : ''}`,
                nights: booking.check_in && booking.check_out
                    ? calculateNights(new Date(booking.check_in), new Date(booking.check_out))
                    : 0,
                guests: `${booking.guests_adults ?? 1} adult${booking.guests_adults !== 1 ? 's' : ''}${(booking.guests_children ?? 0) > 0 ? `, ${booking.guests_children} child${booking.guests_children !== 1 ? 'ren' : ''}` : ''}`,
            },
            flightDetails: null,
            bookingRef: booking.booking_id || '',
            bookingType: 'Hotel',
            provider: 'Hotel Partner',
            paymentState: paymentStateFor(booking.status),
            currencyCode: currency.toUpperCase(),
            locale,
            paidOn: await capturedAt(booking.payment_intent_id, locale),
            lines: totalLines(totalPaid, markup, discount, currency, locale),
            formattedTotal: formatCurrency(totalPaid, currency, locale),
        });
    }

    const booking = await prisma.flight_bookings.findUnique({
        where: { id },
        include: {
            flight_segments: { orderBy: [{ itinerary_index: 'asc' }, { segment_index: 'asc' }, { departure: 'asc' }] },
            passengers: true,
            booking_sessions: { select: { contact: true } },
        },
    });
    if (!booking) return null;

    const currency = booking.confirmed_currency || booking.payment_currency || booking.currency || 'PHP';
    const totalPaid = Number(booking.charged_price ?? booking.confirmed_price ?? booking.total_price ?? 0);
    const invoiceNumber = `INV-${booking.id.slice(0, 8).toUpperCase()}`;
    const locale = booking.locale;
    const issuedDate = formatDate(booking.created_at, locale);
    const carriers = booking.flight_segments.map(s => airlineLogoUrl(s.airline, s.flight_number));
    const uniqueLogos = [...new Set(carriers.filter((url): url is string => url !== null))];
    const logos = new Map(await Promise.all(uniqueLogos.map(async url => [url, await pdfImage(url)] as const)));
    return renderPdf({
        brand: booking.source_brand,
        invoiceNumber,
        issuedDate,
        paymentState: paymentStateFor(booking.status),
        currencyCode: currency.toUpperCase(),
        locale,
        // No capture timestamp is recorded for flights the way `hotel_booking_payments`
        // records one, so the line is left off rather than filled with the booking date.
        paidOn: null,
        billedTo: {
            name: `${booking.passengers[0]?.first_name || ''} ${booking.passengers[0]?.last_name || ''}`.trim(),
            email: (booking.booking_sessions?.contact as { email?: string } | null)?.email || '',
        },
        isHotel: false,
        hotelDetails: null,
        flightDetails: {
            segments: booking.flight_segments.map((segment, i) => ({
                logo: logos.get(carriers[i] ?? ''),
                airline: `${segment.airline || ''} ${segment.flight_number || ''}`.trim(),
                route: `${segment.origin || ''} → ${segment.destination || ''}`,
                date: segment.departure ? new Intl.DateTimeFormat(intlTag(locale), {
                    dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC',
                }).format(segment.departure) : '',
            })),
            passengers: booking.passengers.map((passenger) => ({
                name: `${passenger.first_name || ''} ${passenger.last_name || ''}`.trim(),
                type: passenger.type || 'ADT',
                ticketNumber: passenger.ticket_number || '',
            })),
        },
        bookingRef: booking.pnr || '',
        bookingType: `Flight · ${booking.trip_type ?? 'one-way'}`,
        provider: booking.provider || '',
        formattedTotal: formatCurrency(totalPaid, currency, locale),
    });
}

/**
 * The receipt for a golf booking, once the card has been charged (see `golfReceiptState`). Null when
 * there is nothing to give a receipt for yet: a hold, a request still with the course, or one that
 * ended without a charge. The caller has already checked whose booking it is.
 *
 * In English: golf bookings do not record the language they were made in.
 */
export async function createGolfReceiptPdf(b: GolfBooking): Promise<BookingInvoicePdf | null> {
    const state = golfReceiptState(b);
    if (!state) return null;

    const money = (n: number) => formatCurrency(n, b.currency, 'en');
    const players = [b.leadName, ...b.playerNames].join(', ');
    return renderPdf({
        brand:         null,
        invoiceNumber: `INV-${b.reference}`,
        issuedDate:    formatDate(b.createdAt, 'en'),
        billedTo:      { name: b.leadName, email: b.contactEmail },
        isHotel:       false,
        hotelDetails:  null,
        flightDetails: null,
        golfDetails:   {
            photo:      await pdfImage(b.course.imageUrl),
            courseName: b.course.name,
            place:      [b.course.address, `${b.course.city}, ${b.course.country}`].filter(Boolean).join(' · '),
            teeTime:    `${when(b.startsAt, b.course.timezone)} (${courseClock(b)})`,
            players:    `${b.players} ${b.players === 1 ? 'player' : 'players'}: ${players}`,
        },
        bookingRef:    b.reference,
        bookingType:   'Golf tee time',
        provider:      b.course.name,
        paymentState:  state,
        currencyCode:  b.currency.toUpperCase(),
        locale:        'en',
        // Charged when the team confirmed: that is when the money moved.
        paidOn:        b.confirmedAt ? formatDate(b.confirmedAt, 'en') : null,
        lines: [
            { label: 'Green fees', amount: money(b.greenFee) },
            ...b.extras.map((e) => ({ label: `${EXTRA_NAMES_EN[e.code]} × ${e.quantity}`, amount: money(e.total) })),
            { label: 'Service fee', amount: money(b.serviceFee) },
        ],
        formattedTotal: money(state === 'refunded' ? b.refundAmount : b.total),
    });
}
