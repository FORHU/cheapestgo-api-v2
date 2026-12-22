import { prisma } from '@/lib/prisma';
import { canonicalBrandName } from '@/lib/brand';
import type { StaffBrand } from '@/lib/admin/staffBrand';
import { logAdminAction } from '@/lib/admin/audit';
import { createNotification } from '@/lib/admin/notify';
import { AppError } from '@/middleware/error.middleware';
import { acceptDuffelAirlineChange, listDuffelAirlineChanges } from '@/lib/flights/duffel';
import { changeRecord } from '@/lib/flights/airlineChanges';
import { findDuffelOrderId } from '@/repositories/adminBookings.repository';

/** The storefront this API instance serves, and so whose Duffel account its token opens. */
export const instanceBrand = () => canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);

export interface StaffActor { id?: string; email?: string; role?: string }

const PAGE = 20;
export const changeStates = ['open', 'resolved', 'all'] as const;
export type ChangeState = (typeof changeStates)[number];

async function bookingForOrder(orderId: string) {
    return prisma.flight_bookings.findFirst({
        where: { OR: [{ provider_order_id: orderId }, { duffel_order_id: orderId }] },
        select: { id: true, booking_reference: true, pnr: true },
    });
}

/**
 * Write (or refresh) one change as Duffel describes it.
 *
 * A change someone already answered in the Duffel dashboard arrives with `action_taken` set,
 * and is closed here too so the queue does not ask about it again. A row staff resolved stays
 * resolved whatever Duffel later says.
 */
export async function recordAirlineChange(change: any, brand = instanceBrand()) {
    if (!change?.id || !change?.order_id) return null;
    const data = changeRecord(change);
    const booking = await bookingForOrder(data.duffel_order_id);
    const answered = data.action_taken !== null;
    const existing = await prisma.flight_schedule_changes.findUnique({ where: { duffel_change_id: data.duffel_change_id } });
    const row = await prisma.flight_schedule_changes.upsert({
        where: { duffel_change_id: data.duffel_change_id },
        create: {
            ...data, brand, flight_booking_id: booking?.id ?? null,
            ...(answered ? { resolved_at: data.action_taken_at ?? new Date(), resolved_by: 'Duffel' } : {}),
        },
        update: {
            ...data, updated_at: new Date(),
            flight_booking_id: booking?.id ?? existing?.flight_booking_id ?? null,
            ...(answered && !existing?.resolved_at ? { resolved_at: data.action_taken_at ?? new Date(), resolved_by: 'Duffel' } : {}),
        },
    });
    if (!existing && !answered) {
        await createNotification('Airline schedule change',
            `An airline changed flight booking ${booking?.booking_reference ?? booking?.pnr ?? data.duffel_order_id}. Review it under Schedule changes.`,
            'booking');
    }
    return row;
}

export async function listScheduleChanges(state: ChangeState, brand: StaffBrand, page: number) {
    const where = {
        ...(state === 'open' ? { resolved_at: null } : state === 'resolved' ? { resolved_at: { not: null } } : {}),
        ...(brand === 'All' ? {} : { brand }),
    };
    const [total, rows] = await Promise.all([
        prisma.flight_schedule_changes.count({ where }),
        prisma.flight_schedule_changes.findMany({
            where, orderBy: { detected_at: 'desc' }, skip: (page - 1) * PAGE, take: PAGE,
            include: { flight_bookings: { select: { id: true, booking_reference: true, pnr: true, status: true, user_id: true } } },
        }),
    ]);
    return {
        total, page, totalPages: Math.ceil(total / PAGE),
        changes: rows.map(r => ({
            id: r.id,
            duffelChangeId: r.duffel_change_id,
            orderId: r.duffel_order_id,
            brand: r.brand,
            booking: r.flight_bookings ? {
                id: r.flight_bookings.id,
                reference: r.flight_bookings.booking_reference ?? r.flight_bookings.pnr ?? r.flight_bookings.id,
                status: r.flight_bookings.status,
            } : null,
            availableActions: r.available_actions,
            actionTaken: r.action_taken,
            added: r.added,
            removed: r.removed,
            detectedAt: r.detected_at,
            resolvedAt: r.resolved_at,
            resolvedBy: r.resolved_by,
            resolutionNote: r.resolution_note,
            /** Whether this API can answer Duffel for it: only the instance that owns the account can. */
            actionableHere: !r.brand || r.brand === instanceBrand(),
        })),
    };
}

/** Ask Duffel for an order's changes, for a booking whose webhook may never have arrived. */
export async function syncChangesForBooking(flightBookingId: string, actor: StaffActor) {
    const orderId = await findDuffelOrderId(flightBookingId);
    if (!orderId) throw new AppError(422, 'This booking has no Duffel order to check.', 'ORDER_NOT_FOUND');
    let changes: any[];
    try {
        changes = await listDuffelAirlineChanges(orderId);
    } catch (err: any) {
        if (err?.status === 404) throw new AppError(404, 'Duffel could not find this order in the connected account.', 'DUFFEL_ORDER_NOT_FOUND');
        throw new AppError(502, 'Duffel did not answer. Try again shortly.', 'DUFFEL_ERROR');
    }
    for (const change of changes) await recordAirlineChange(change);
    await logAdminAction({ action: 'schedule_changes_checked', adminId: actor.id, adminEmail: actor.email,
        actorRole: actor.role, targetId: flightBookingId, details: { found: changes.length } }).catch(() => undefined);
    return { found: changes.length };
}

async function openChange(id: string) {
    const row = await prisma.flight_schedule_changes.findUnique({ where: { id } });
    if (!row) throw new AppError(404, 'Schedule change not found', 'NOT_FOUND');
    if (row.resolved_at) throw new AppError(409, 'This change has already been resolved.', 'ALREADY_RESOLVED');
    return row;
}

/**
 * Accept the airline's new itinerary. Irreversible at the airline, so it runs only on a staff
 * member's explicit action, and only on the instance whose Duffel account holds the order.
 */
export async function acceptScheduleChange(id: string, actor: StaffActor, note?: string) {
    const row = await openChange(id);
    if (row.brand && row.brand !== instanceBrand()) {
        throw new AppError(409, `Accept this change in ${row.brand}'s Duffel dashboard, then mark it resolved here.`, 'WRONG_INSTANCE');
    }
    if (!row.available_actions.includes('accept')) {
        throw new AppError(409, 'Duffel does not offer acceptance for this change. Handle it in the Duffel dashboard, then mark it resolved.', 'NOT_ACCEPTABLE');
    }
    let accepted: any;
    try {
        accepted = await acceptDuffelAirlineChange(row.duffel_change_id);
    } catch (err: any) {
        throw new AppError(502, `Duffel refused the acceptance: ${err?.message ?? 'no reason given'}`, 'DUFFEL_ERROR');
    }
    const now = new Date();
    const updated = await prisma.flight_schedule_changes.update({
        where: { id },
        data: {
            action_taken: 'accepted', action_taken_at: accepted?.action_taken_at ? new Date(accepted.action_taken_at) : now,
            available_actions: Array.isArray(accepted?.available_actions) ? accepted.available_actions : [],
            resolved_at: now, resolved_by: actor.email ?? actor.id ?? 'staff', resolution_note: note ?? null, updated_at: now,
        },
    });
    await logAdminAction({ action: 'schedule_change_accepted', adminId: actor.id, adminEmail: actor.email, actorRole: actor.role,
        targetId: row.flight_booking_id ?? row.duffel_order_id, reason: note,
        details: { changeId: row.duffel_change_id, orderId: row.duffel_order_id } }).catch(() => undefined);
    return updated;
}

/** Close a change handled some other way — a cancellation, a rebooking, or in the Duffel dashboard. */
export async function resolveScheduleChange(id: string, actor: StaffActor, note: string) {
    await openChange(id);
    const now = new Date();
    const updated = await prisma.flight_schedule_changes.update({
        where: { id },
        data: { resolved_at: now, resolved_by: actor.email ?? actor.id ?? 'staff', resolution_note: note, updated_at: now },
    });
    await logAdminAction({ action: 'schedule_change_resolved', adminId: actor.id, adminEmail: actor.email, actorRole: actor.role,
        targetId: updated.flight_booking_id ?? updated.duffel_order_id, reason: note,
        details: { changeId: updated.duffel_change_id } }).catch(() => undefined);
    return updated;
}
