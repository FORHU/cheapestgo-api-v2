import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import type { StaffBrand } from '@/lib/admin/staffBrand';
import { normaliseBooking, type AdminBookingType } from '@/lib/admin/normaliseBooking';
import { formatStripeAmount, ZERO_DECIMAL_CURRENCIES } from '@/lib/pricing';
import { AppError } from '@/middleware/error.middleware';

export const bookingSources = [
    'bookings',
    'hotel_bookings',
    'flight_bookings',
    'booking_sessions',
    'golf_bookings',
] as const;
type Source = (typeof bookingSources)[number];
interface BookingRow {
    id: string;
    source: Source;
    type: AdminBookingType;
    reference: string;
    user_id: string;
    created_at: string;
    supplier_reference: string | null;
    ticketing: string | null;
    context: Record<string, unknown>;
    brand: string;
    attention: string | null;
}

// A stay can have a lifecycle and a sale. Prefer the sale, retaining the attempt's reference
// and events. An unsuccessful attempt must remain searchable even if no sale was ever written.
// Some imported stays store the provider object as a JSON string instead of an object.
const supplierRef = Prisma.sql`COALESCE(b.provider_metadata->>'supplierRef', CASE WHEN jsonb_typeof(b.provider_metadata)='string'
    THEN substring((b.provider_metadata #>> '{}') from '"supplierRef"[[:space:]]*:[[:space:]]*"?([[:alnum:]_.:/-]+)') END)`;
// Older sales only have duffel_order_id. A PNR identifies an airline reservation, not a Duffel order.
const duffelOrderId = Prisma.sql`CASE WHEN lower(trim(f.provider)) = 'duffel' THEN COALESCE(
    substring(trim(f.provider_order_id) from '^ord_[A-Za-z0-9_-]+$'),
    substring(trim(f.duffel_order_id) from '^ord_[A-Za-z0-9_-]+$')) END`;

export async function findDuffelOrderId(id: string): Promise<string | null> {
    const [row] = await prisma.$queryRaw<{ order_id: string | null }[]>`
        SELECT ${duffelOrderId} AS order_id FROM flight_bookings f WHERE f.id = ${id}::uuid`;
    return row?.order_id ?? null;
}

/** A flight that has a ticket on record, by any of the ways one has been stored over time. */
const flightTicketed = Prisma.sql`(f.ticketed_at IS NOT NULL OR f.status = 'ticketed' OR
            (jsonb_typeof(f.ticket_numbers) = 'array' AND f.ticket_numbers <> '[]'::jsonb))`;

/**
 * Why a booking needs a person, or NULL when it does not (the "Needs attention" view).
 *
 * Each reason is a state the code cannot finish on its own: a supplier that never answered,
 * money that failed to go back, a ticket that never arrived for a flight still to come. A
 * reason is kept to what has been true for long enough that the sweeps have had their chance,
 * so the queue holds what is actually stuck rather than what is merely in progress.
 */
const hotelAttention = (h: Prisma.Sql) => Prisma.sql`CASE
            WHEN ${h}.status = 'NEEDS_REVIEW' THEN 'Supplier result unknown'
            WHEN ${h}.status = 'REFUND_FAILED' THEN 'Refund failed'
            WHEN ${h}.status IN ('CANCEL_REQUESTED','REFUND_PENDING') AND ${h}.updated_at < now() - interval '1 hour'
                THEN 'Cancellation not finished after an hour'
            WHEN ${h}.status = 'SUPPLIER_BOOKING' AND ${h}.updated_at < now() - interval '15 minutes'
                THEN 'Waiting on the supplier for over 15 minutes'
            WHEN ${h}.status = 'PAYMENT_AUTHORIZED' AND ${h}.updated_at < now() - interval '1 hour'
                THEN 'Card held but the booking never started'
        END`;

const indexSql = Prisma.sql`
    WITH stay_links AS (
        SELECT DISTINCT ON (sale) sale, attempt FROM (
            SELECT b.id AS sale, h.id AS attempt, 1 AS priority FROM bookings b
                JOIN hotel_bookings h ON h.booking_reference = b.booking_id
            UNION ALL
            SELECT b.id, h.id, 2 FROM bookings b JOIN hotel_bookings h ON h.booking_reference = b.booking_reference
            UNION ALL
            SELECT b.id, h.id, 3 FROM bookings b JOIN hotel_bookings h ON h.payment_intent_id = b.payment_intent_id
        ) candidates ORDER BY sale, priority, attempt
    )
    SELECT b.id, 'bookings' AS source, 'hotel' AS type, b.booking_id AS reference,
        COALESCE(h.supplier_reference, ${supplierRef}) AS supplier_reference,
        b.user_id, b.created_at, NULL::text AS ticketing, h.id AS lifecycle_id,
        ARRAY[h.id::text, b.booking_reference, h.booking_reference, b.provider_metadata->>'clientReference',
              ${supplierRef}, b.property_name, b.holder_email] AS aliases,
        jsonb_build_object('status', b.status, 'total_price', b.total_price, 'currency', b.currency,
            'property_name', b.property_name, 'room_name', b.room_name, 'check_in', b.check_in, 'check_out', b.check_out,
            'charged_price', b.charged_price, 'markupAmount', b.provider_metadata->'markupAmount',
            'estimatedMarginPhp', h.draft->'estimatedMarginPhp',
            'holder_first_name', b.holder_first_name, 'holder_last_name', b.holder_last_name) AS context,
        CASE WHEN b.status = 'cancelled_refund_failed' THEN 'Refund failed after cancellation'
            ELSE ${hotelAttention(Prisma.sql`h`)} END AS attention
    FROM bookings b LEFT JOIN stay_links l ON l.sale = b.id LEFT JOIN hotel_bookings h ON h.id = l.attempt
    UNION ALL
    SELECT h.id, 'hotel_bookings', 'hotel', h.booking_reference, h.supplier_reference, h.user_id, h.created_at, NULL, h.id,
        ARRAY[h.property_name], jsonb_build_object('estimatedMarginPhp', h.draft->'estimatedMarginPhp', 'status', h.status, 'currency', h.currency, 'property_name', h.property_name,
            'check_in', h.check_in, 'check_out', h.check_out, 'total_price', CASE WHEN lower(h.currency) IN
            (${Prisma.join([...ZERO_DECIMAL_CURRENCIES])}) THEN h.amount_minor ELSE h.amount_minor / 100.0 END),
        CASE WHEN h.status = 'CONFIRMED' AND h.updated_at < now() - interval '15 minutes'
            THEN 'Confirmed by the supplier but no sale recorded' ELSE ${hotelAttention(Prisma.sql`h`)} END
    FROM hotel_bookings h WHERE NOT EXISTS (SELECT 1 FROM stay_links l WHERE l.attempt = h.id)
    UNION ALL
    SELECT f.id, 'flight_bookings', 'flight', COALESCE(NULLIF(f.booking_reference,''),NULLIF(f.pnr,''),f.id::text),
        COALESCE(${duffelOrderId}, f.provider_order_id, f.duffel_order_id, NULLIF(f.pnr,'')), f.user_id, f.created_at,
        CASE WHEN ${flightTicketed} THEN 'Ticket issued' ELSE 'No ticket recorded' END, f.session_id, ARRAY[f.pnr, f.duffel_order_id, bs.id::text, bs.booking_reference],
        jsonb_build_object('status', f.status, 'currency', f.currency, 'charged_price', f.charged_price,
            'total_price', f.total_price, 'pnr', f.pnr, 'can_check_duffel', (${duffelOrderId}) IS NOT NULL),
        CASE
            WHEN f.status = 'cancel_failed' THEN 'Cancellation failed'
            WHEN f.status = 'refund_failed' THEN 'Refund failed'
            WHEN EXISTS (SELECT 1 FROM flight_schedule_changes sc WHERE sc.flight_booking_id = f.id AND sc.resolved_at IS NULL)
                THEN 'Airline changed the schedule'
            WHEN f.status = 'cancel_requested' AND COALESCE(f.cancellation_requested_at, f.created_at) < now() - interval '1 hour'
                THEN 'Cancellation not confirmed after an hour'
            WHEN f.status IN ('confirmed','booked','pending','pnr_created','awaiting_ticket') AND NOT ${flightTicketed}
                AND f.created_at < now() - interval '2 hours'
                AND EXISTS (SELECT 1 FROM flight_segments s WHERE s.booking_id = f.id AND s.departure > now())
                THEN 'No ticket two hours after booking'
        END
    FROM flight_bookings f LEFT JOIN booking_sessions bs ON bs.id = f.session_id
    UNION ALL
    SELECT bs.id, 'booking_sessions', 'flight', COALESCE(bs.booking_reference,bs.id::text),
        COALESCE(bs.duffel_pre_order_id,bs.duffel_pre_order_pnr), bs.user_id, bs.created_at,
        CASE WHEN bs.duffel_pre_order_ticketed THEN 'Ticket issued' ELSE 'No ticket recorded' END,
        bs.id, ARRAY[bs.duffel_pre_order_pnr], jsonb_build_object('status', CASE WHEN bs.status='failed' AND bs.lifecycle_status='PAYMENT_PENDING' THEN 'FAILED' ELSE bs.lifecycle_status END, 'currency',bs.currency,
            'charged_price',bs.charged_price,'pnr',bs.duffel_pre_order_pnr),
        CASE WHEN bs.lifecycle_status = 'NEEDS_REVIEW' THEN 'Airline result unknown'
            WHEN bs.lifecycle_status = 'SUPPLIER_BOOKING' THEN 'Waiting on the airline for over 15 minutes' END
    FROM booking_sessions bs WHERE (bs.lifecycle_status IN ('FAILED','NEEDS_REVIEW') OR bs.status = 'failed'
            OR (bs.lifecycle_status = 'SUPPLIER_BOOKING' AND bs.updated_at < now() - interval '15 minutes'))
        AND NOT EXISTS (SELECT 1 FROM flight_bookings f WHERE f.session_id = bs.id)
        AND NOT EXISTS (SELECT 1 FROM flight_bookings f WHERE f.payment_intent_id = bs.payment_intent_id)
    UNION ALL
    SELECT g.id, 'golf_bookings', 'golf', g.reference, NULL, g.user_id, g.created_at, NULL, NULL,
        ARRAY[c.name,g.contact_email], jsonb_build_object('status', g.status, 'currency',g.currency, 'total_price',g.total,
            'lead_passenger_name',g.lead_name,'course_name',c.name), NULL::text
    FROM golf_bookings g JOIN golf_courses c ON c.id = g.course_id`;

/** 'all' rather than an optional, so a caller that omits the filter reads as asking for everything. */
export const bookingProducts = ['all', 'hotel', 'flight', 'golf'] as const;
export type BookingProduct = (typeof bookingProducts)[number];

/** `attention` narrows the index to bookings a person has to act on. */
export const bookingViews = ['all', 'attention'] as const;
export type BookingView = (typeof bookingViews)[number];

const SIZE = 20;
export async function listAdminBookings(page: number, q: string, brand: StaffBrand = 'All',
    product: BookingProduct = 'all', view: BookingView = 'all') {
    const search = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    // Both narrow the same row set, so they are combined rather than chosen between — searching
    // inside flights has to mean both conditions, not whichever clause was written last.
    const filters: Prisma.Sql[] = [];
    if (q) filters.push(Prisma.sql`(r.id::text ILIKE ${search} OR r.user_id::text ILIKE ${search}
        OR r.reference ILIKE ${search} OR r.supplier_reference ILIKE ${search}
        OR EXISTS (SELECT 1 FROM unnest(r.aliases) a WHERE a ILIKE ${search}))`);
    if (product !== 'all') filters.push(Prisma.sql`r.type = ${product}`);
    if (view === 'attention') filters.push(Prisma.sql`r.attention IS NOT NULL`);
    const where = filters.length ? Prisma.sql`WHERE ${Prisma.join(filters, ' AND ')}` : Prisma.empty;
    const [result] = await prisma.$queryRaw<{ total: number; rows: BookingRow[] }[]>`
        WITH matches AS NOT MATERIALIZED (SELECT r.* FROM (${indexSql}) r
            ${brand === 'All' ? Prisma.empty : Prisma.sql`JOIN staff_booking_brands owned ON owned.source=r.source AND owned.id=r.id AND owned.brand=${brand}`}
            ${where}),
        page_rows AS (SELECT * FROM matches ORDER BY created_at DESC NULLS LAST, source, id LIMIT ${SIZE} OFFSET ${(page - 1) * SIZE})
        SELECT (SELECT count(*)::int FROM matches) AS total, COALESCE((SELECT jsonb_agg(to_jsonb(p) ||
            jsonb_build_object('brand', (SELECT brand FROM staff_booking_brands b WHERE b.source=p.source AND b.id=p.id),
            'context', p.context || CASE WHEN p.source = 'flight_bookings' THEN jsonb_build_object(
                'segments',(SELECT jsonb_agg(jsonb_build_object('airline',s.airline,'flight_number',s.flight_number,
                    'origin',s.origin,'destination',s.destination,'departure',s.departure) ORDER BY s.departure,s.id)
                    FROM flight_segments s WHERE s.booking_id=p.id),
                'lead_passenger_name',(SELECT concat_ws(' ',a.first_name,a.last_name) FROM passengers a WHERE a.booking_id=p.id
                    ORDER BY a.created_at,a.id LIMIT 1)) ELSE '{}'::jsonb END) ORDER BY p.created_at DESC NULLS LAST,p.source,p.id)
            FROM page_rows p), '[]'::jsonb) AS rows`;
    const bookings = result.rows.map((r) => ({
        ...normaliseBooking({ ...r.context, ...r }, r.type),
        ...(typeof r.context.markupAmount === 'number' ? { markupAmount: r.context.markupAmount } : {}),
        ...(typeof r.context.estimatedMarginPhp === 'number' ? { estimatedMarginPhp: r.context.estimatedMarginPhp } : {}),
        amountKnown: r.context.charged_price != null || r.context.total_price != null,
        brand: r.brand,
        source: r.source,
        supplierReference: r.supplier_reference,
        canCheckDuffelOrder: r.context.can_check_duffel === true,
        ticketingStatus: r.ticketing,
        attention: r.attention ?? null,
    }));
    return { bookings, total: result.total, page, totalPages: Math.ceil(result.total / SIZE) };
}

interface HistoryEvent {
    at: Date | string;
    label: string;
    detail: string | null;
}
async function flightSaleHistory(id: string, ticketIssued: boolean) {
    const events: HistoryEvent[] = [];
    const undated: Omit<HistoryEvent, 'at'>[] = [];
    const flight = await prisma.flight_bookings.findUniqueOrThrow({
        where: { id },
        select: { created_at: true, ticketed_at: true, cancellation_log: true,
            cancellation_requested_at: true, cancellation_completed_at: true,
            flight_booking_notes: { select: { created_at: true, note: true } },
            booking_financial_events: { where: { event_type: { in: ['payment', 'refund'] } },
                select: { event_type: true, amount: true, currency: true, created_at: true } } },
    });
    events.push({ at: flight.created_at, label: 'Flight booking created', detail: null });
    if (flight.ticketed_at) events.push({ at: flight.ticketed_at, label: 'Ticket issued', detail: 'Recorded on the flight booking' });
    else if (ticketIssued) {
        undated.push({ label: 'Ticket issued', detail: 'The booking confirms a ticket. Its issue time was not saved.' });
    }
    for (const payment of flight.booking_financial_events) {
        events.push({ at: payment.created_at, label: payment.event_type === 'payment' ? 'Payment recorded' : 'Refund recorded',
            detail: `${payment.currency} ${payment.amount.toString()}` });
    }
    const [emails, refunds] = await Promise.all([
        prisma.email_logs.findMany({ where: { booking_id: id },
            select: { email_type: true, status: true, created_at: true, sent_at: true } }),
        prisma.refund_logs.findMany({ where: { booking_id: id },
            select: { requested_at: true, processed_at: true, requested_amount: true, currency: true, status: true } }),
    ]);
    for (const mail of emails) {
        const kind = mail.email_type === 'ticketed' ? 'Ticket confirmation' : mail.email_type.replace(/_/g, ' ');
        const sent = mail.status === 'sent' && mail.sent_at;
        events.push({ at: sent || mail.created_at, label: sent ? 'Email sent' : 'Email logged',
            detail: `${kind} · ${mail.status}` });
    }
    for (const refund of refunds) {
        events.push({ at: refund.requested_at, label: 'Refund requested',
            detail: [refund.currency, refund.requested_amount.toString()].filter(Boolean).join(' ') });
        if (refund.processed_at) events.push({ at: refund.processed_at, label: 'Refund processed', detail: refund.status });
    }
    const cancellationTimes = new Set<number>();
    for (const entry of Array.isArray(flight.cancellation_log) ? flight.cancellation_log : []) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at))) continue;
        cancellationTimes.add(Date.parse(entry.at));
        events.push({
            at: entry.at,
            label: String(entry.newStatus ?? 'Cancellation update'),
            detail: typeof entry.note === 'string' ? entry.note : null,
        });
    }
    for (const [at, label] of [[flight.cancellation_requested_at, 'Cancellation requested'],
        [flight.cancellation_completed_at, 'Cancellation completed']] as const) {
        if (at && !cancellationTimes.has(at.getTime())) events.push({ at, label, detail: null });
    }
    events.push(
        ...flight.flight_booking_notes.map((n) => ({ at: n.created_at, label: 'Staff note', detail: n.note })),
    );
    return { events, undated };
}

export async function bookingHistory(source: Source, id: string) {
    const [booking] = await prisma.$queryRaw<{ reference: string; lifecycle_id: string | null; ticketing: string | null }[]>`
        SELECT reference, lifecycle_id, ticketing FROM (${indexSql}) r WHERE r.source=${source} AND r.id=${id}::uuid`;
    if (!booking) throw new AppError(404, 'Booking not found', 'NOT_FOUND');
    const { reference } = booking;
    let lifecycle = booking.lifecycle_id;
    const events: HistoryEvent[] = [];
    const undated: Omit<HistoryEvent, 'at'>[] = [];
    if (source === 'flight_bookings' && !lifecycle) {
        // Some imports link checkout only through payment. Require a one-to-one match for this customer.
        const matches = await prisma.$queryRaw<{ id: string }[]>`
            SELECT s.id FROM flight_bookings f JOIN booking_sessions s
              ON s.payment_intent_id = NULLIF(f.payment_intent_id, '') AND s.user_id = f.user_id
            WHERE f.id = ${id}::uuid AND NOT EXISTS (SELECT 1 FROM flight_bookings other
                WHERE other.id <> f.id AND (other.session_id = s.id OR other.payment_intent_id = f.payment_intent_id))
            LIMIT 2`;
        if (matches.length === 1) lifecycle = matches[0].id;
    }
    const attemptSource = source === 'bookings' ? 'hotel_bookings' : source === 'flight_bookings' ? 'booking_sessions' : null;
    const attempt = lifecycle && attemptSource ? Prisma.sql`OR (r.booking_source=${attemptSource} AND r.booking_id=${lifecycle}::uuid)` : Prisma.empty;
    const refundEvents = await prisma.$queryRaw<{ at: Date; status: string; amount_minor: bigint; currency: string;
        reason: string; actor: string; provider_ref: string | null; failure: string | null }[]>`
        SELECT a.created_at AS at, a.new_value->>'status' AS status, r.amount_minor, r.currency, r.reason,
            COALESCE(a.admin_email, a.actor_role) AS actor, a.details->>'providerReference' AS provider_ref,
            a.details->>'failure' AS failure FROM staff_refunds r JOIN admin_audit_log a ON a.target_id=r.id::text
        WHERE a.details->>'resourceType'='staff_refund' AND ((r.booking_source=${source} AND r.booking_id=${id}::uuid) ${attempt})`;
    for (const event of refundEvents) {
        events.push({ at: event.at, label: `Staff refund · ${event.status}`,
            detail: [`${formatStripeAmount(Number(event.amount_minor), event.currency)} ${event.currency}`, event.reason,
                event.actor, event.provider_ref, event.failure].filter(Boolean).join(' · ') });
    }
    if (lifecycle) {
        const hotel = source === 'bookings' || source === 'hotel_bookings';
        const table = hotel
            ? Prisma.sql`hotel_booking_events WHERE booking_id`
            : Prisma.sql`flight_booking_events WHERE session_id`;
        events.push(
            ...(await prisma.$queryRaw<
                HistoryEvent[]
            >`SELECT created_at AS at, concat_ws(' → ',from_status,to_status) AS label,
            concat_ws(' · ',actor,reason) AS detail FROM ${table}=${lifecycle}::uuid`),
        );
    }
    if (source === 'bookings') {
        if (!lifecycle) {
            const sale = await prisma.bookings.findUniqueOrThrow({
                where: { id },
                select: { status: true, updated_at: true },
            });
            if (sale.updated_at && sale.status?.toLowerCase().startsWith('cancel')) {
                events.push({ at: sale.updated_at, label: 'Last update to cancelled booking', detail: sale.status });
            }
        }
        // The amendment writer records a notification with the booking's exact reference.
        const changes = await prisma.notifications.findMany({
            where: {
                type: 'booking',
                title: 'Booking Amended',
                user_id: null,
                description: `Booking ${reference} contact details were changed by the guest.`,
            },
            select: { created_at: true },
        });
        events.push(...changes.map((e) => ({ at: e.created_at, label: 'Contact details amended', detail: 'Guest' })));
        const refunds = await prisma.refund_logs.findMany({
            where: { booking_id: reference },
            select: { requested_at: true, status: true, status_reason: true },
        });
        events.push(
            ...refunds.map((r) => ({
                at: r.requested_at,
                label: 'Refund requested',
                detail: r.status_reason ?? r.status,
            })),
        );
    }
    if (source === 'flight_bookings') {
        const sale = await flightSaleHistory(id, booking.ticketing === 'Ticket issued');
        events.push(...sale.events);
        undated.push(...sale.undated);
    }
    if (source === 'golf_bookings') {
        const g = await prisma.golf_bookings.findUniqueOrThrow({
            where: { id },
            select: { requested_at: true, confirmed_at: true, closed_at: true, close_reason: true, status: true },
        });
        if (g.requested_at) events.push({ at: g.requested_at, label: 'Requested', detail: null });
        if (g.confirmed_at) events.push({ at: g.confirmed_at, label: 'Confirmed', detail: null });
        if (g.closed_at) events.push({ at: g.closed_at, label: g.status, detail: g.close_reason });
    }
    const notes = await prisma.staff_booking_notes.findMany({
        where: { booking_source: source, booking_id: id },
        select: { created_at: true, note: true, author_email: true },
    });
    events.push(...notes.map((n) => ({ at: n.created_at, label: 'Staff note',
        detail: n.author_email ? `${n.note} · ${n.author_email}` : n.note })));
    const actions = await prisma.admin_audit_log.findMany({
        where: {
            target_id: { in: [id, reference] },
            action: {
                in: [
                    'hotel_cancel',
                    'hotel_cancel_refund_override',
                    'flight_cancel',
                    'booking_rebuilt',
                    'refund_booking',
                    'confirmation_resent',
                    'schedule_change_accepted',
                    'schedule_change_resolved',
                ],
            },
        },
        select: { created_at: true, action: true, reason: true },
    });
    events.push(...actions.map((a) => ({ at: a.created_at, label: a.action, detail: a.reason })));
    if ((source === 'flight_bookings' || source === 'booking_sessions') && lifecycle) {
        // Older databases never had the optional completion timestamp. Preserve all available history during rollout.
        const [session] = await prisma.$queryRaw<{ created_at: Date; completed_at: Date | null }[]>`
            SELECT s.created_at, (to_jsonb(s)->>'completed_at')::timestamptz AS completed_at
            FROM booking_sessions s WHERE s.id = ${lifecycle}::uuid`;
        if (session) events.push({ at: session.created_at, label: 'Checkout started', detail: null });
        if (session?.completed_at) events.push({ at: session.completed_at, label: 'Checkout completed', detail: null });
        if (source === 'booking_sessions' && booking.ticketing === 'Ticket issued') {
            undated.push({ label: 'Ticket issued', detail: 'Checkout records a ticket from the supplier. Its issue time was not saved.' });
        }
    }
    return { events: events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime()), undated };
}

/** A note for the next person to open this booking. Checked against the index so a typo is a 404. */
export async function addStaffBookingNote(source: Source, id: string, note: string, author: { id?: string; email?: string }) {
    const [exists] = await prisma.$queryRaw<{ found: number }[]>`
        SELECT 1 AS found FROM (${indexSql}) r WHERE r.source=${source} AND r.id=${id}::uuid LIMIT 1`;
    if (!exists) throw new AppError(404, 'Booking not found', 'NOT_FOUND');
    return prisma.staff_booking_notes.create({
        data: { booking_source: source, booking_id: id, note, author_id: author.id ?? null, author_email: author.email ?? null },
        select: { id: true, created_at: true },
    });
}
