/** Staff booking and payment reads use their individual permissions. Remaining legacy
 * routes retain the additional administrator guard while their migration is in progress. */

import { readBrand, recordBrand, staffBrand } from '@/lib/admin/staffBrand';
import { hotelMarkupEnabled, markupBrands } from '@/lib/hotels/markupPolicy';
import {
    createMarkupRule, listMarkupRules, previewInput, previewMarkup, ruleInput, updateMarkupRule,
} from '@/services/markupRules.service';
import { platformConnections, setOauthClientActive } from '@/services/platformConnections.service';
import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth, requirePermission } from '@/middleware/auth.middleware';
import { adminContentService } from '@/services/adminContent.service';
import { adminSettingsService } from '@/services/adminSettings.service';
import { adminStripeService } from '@/services/adminStripe.service';
import { approveRefund, executeRefund, refundRequestBody, refundView, requestRefund } from '@/services/staffRefunds.service';
import { hasPermission } from '@/lib/auth/permissions';
import { logPermissionRefusal } from '@/lib/auth/permissionLog';
import { adminRevenueService } from '@/services/adminRevenue.service';
import { brandSalesTotals, readReport, reportQuery } from '@/repositories/managementReports.repository';
import { adminMobileService } from '@/services/adminMobile.service';
import { adminTravelgatexService } from '@/services/adminTravelgatex.service';
import { AppError } from '@/middleware/error.middleware';
import {
    acceptScheduleChange, changeStates, listScheduleChanges, resolveScheduleChange, syncChangesForBooking,
} from '@/services/scheduleChanges.service';
import { addStaffBookingNote, bookingHistory, listAdminBookings, bookingSources, bookingProducts, bookingViews } from '@/repositories/adminBookings.repository';
import { readHotelEarnings } from '@/services/hotelEarnings.service';
import { readStaffDuffelOrder } from '@/services/staffDuffelOrder.service';
import { stripeActivity, activityQuery } from '@/services/stripeActivity.service';
import { prisma } from '@/lib/prisma';
import { Prisma, type users as UserRow } from '@prisma/client';
import { normaliseEmail } from '@/repositories/auth.repository';
import { validateRoleChange } from '@/lib/auth/roleChange';
import { suspendUser } from '@/lib/auth/suspension';
import { customerProfile } from '@/services/customerProfile.service';
import { createVoucher, deleteVoucher, updateVoucher, voucherInput, voucherUpdate } from '@/services/vouchers.service';
import { orAccountNotFound, orAccountReferenced } from '@/lib/admin/accountNotFound';
import { roleLabel } from '@/lib/auth/roles';
import { logAdminAction } from '@/lib/admin/audit';
import { RUNNABLE_CRONS } from '@/lib/admin/runnableCrons';
import { createNotification } from '@/lib/admin/notify';
import { adminPaymentsService } from '@/services/adminPayments.service';
import { z } from 'zod';
import { paymentEvidenceService } from '@/services/paymentEvidence.service';
import { mailConfigured, sendBulk } from '@/lib/email/mailer';
import React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { EvidencePdfDocument } from '@/components/EvidencePdfDocument';
import { saveEvidenceExport, findEvidenceExport } from '@/repositories/paymentEvidenceExport.repository';
import { HotelsService } from '@/services/hotels.service';
import { findUnrecordedReservations, findBookingsMissingBrand } from '@/lib/admin/reconciliation';
import { bookingRebuildService, REBUILD_STATUSES } from '@/services/bookingRebuild.service';
import { FlightsService } from '@/services/flights.service';
import { isDeliverableEmail, publicEmail } from '@/lib/users/accountEmail';

const router: Router = Router();

// The same two services the customer's own Cancel button goes through. Held here rather than
// reached for through a controller, because ADR-0004's whole point is that there is no second
// implementation for the team to drift away from.
const hotels = new HotelsService();
const flights = new FlightsService();

router.use(requireAuth);

router.get('/reports', requirePermission('reports.view'), async (req, res, next) => {
    try {
        res.set('Cache-Control', 'no-store').json(await readReport(reportQuery.parse(req.query)));
    } catch (err) { next(err); }
});

const refundActor = (req: Request) => ({ adminId: req.user!.sub, actorRole: req.user!.role,
    adminEmail: req.user!.email, ip: req.ip, userAgent: req.get('user-agent') });
const financeRole = async (req: Request) => ['admin', 'finance_manager'].includes(req.user!.role);
const approvePermission = requirePermission('payments.refund.approve', financeRole);
const executePermission = requirePermission('payments.refund.execute', financeRole);

router.post('/refunds', requirePermission('payments.refund.request'), async (req, res, next) => {
    try {
        const input = refundRequestBody.parse(req.body);
        const permission = 'conversationId' in input.target ? 'support.conversations.reply' : 'bookings.view';
        if (!(await hasPermission(req.user!.role, permission))) throw new AppError(403, 'Forbidden', 'FORBIDDEN');
        res.json(await requestRefund(input, refundActor(req)));
    } catch (err) {
        if (err instanceof AppError && err.statusCode === 403) {
            await logPermissionRefusal(req.user!, 'payments.refund.request', req.originalUrl, 'resource');
        }
        next(err);
    }
});

router.get('/refunds', approvePermission, async (req, res, next) => {
    try {
        const { status, page } = z.object({
            status: z.enum(['requested', 'approved', 'processing', 'pending', 'failed', 'complete']).default('requested'),
            page: z.coerce.number().int().min(1).max(1000000).default(1),
        }).parse(req.query);
        const brand = readBrand(req.query.brand);
        const rows = brand === 'All' ? await prisma.staff_refunds.findMany({ where: { status },
            orderBy: [{ created_at: 'asc' }, { id: 'asc' }], skip: (page - 1) * 25, take: 26 }) :
            await prisma.$queryRaw<Awaited<ReturnType<typeof prisma.staff_refunds.findMany>>>`
                SELECT r.* FROM staff_refunds r LEFT JOIN staff_booking_brands b ON b.id=r.booking_id AND b.source=r.booking_source
                WHERE r.status=${status} AND coalesce(nullif(b.brand,'Unattributed'), ${recordBrand(Prisma.sql`NULL::text`, Prisma.sql`r.booking_reference`)})=${brand}
                ORDER BY r.created_at,r.id LIMIT 26 OFFSET ${(page - 1) * 25}`;
        res.set('Cache-Control', 'no-store').json({ items: rows.slice(0, 25).map(refundView), hasMore: rows.length > 25 });
    } catch (err) { next(err); }
});

router.post('/refunds/:id/approve', approvePermission, async (req, res, next) => {
    try {
        res.json(await approveRefund(z.string().uuid().parse(req.params.id), refundActor(req)));
    } catch (err) { next(err); }
});

router.post('/refunds/:id/execute', executePermission, async (req, res, next) => {
    try {
        const { attempt } = z.object({ attempt: z.number().int().nonnegative() }).strict().parse(req.body);
        res.json(await executeRefund(z.string().uuid().parse(req.params.id), attempt, refundActor(req)));
    } catch (err) { next(err); }
});

router.get('/bookings', requirePermission('bookings.view'), async (req, res, next) => {
    try {
        const { page, q, brand, product, view } = z.object({
            page: z.coerce.number().int().min(1).max(10000000).default(1),
            q: z.string().trim().max(200).default(''),
            brand: staffBrand.default('All'),
            product: z.enum(bookingProducts).default('all'),
            view: z.enum(bookingViews).default('all'),
        }).parse(req.query);
        res.json(await listAdminBookings(page, q, brand, product, view));
    } catch (err) { next(err); }
});

// ── Booking desk: staff notes and resent confirmations ─────────────────────────
router.post('/bookings/:source/:id/notes', requirePermission('bookings.view'), async (req, res, next) => {
    try {
        const { source, id } = z.object({ source: z.enum(bookingSources), id: z.string().uuid() }).parse(req.params);
        const { note } = z.object({ note: z.string().trim().min(1).max(2000) }).strict().parse(req.body ?? {});
        res.status(201).json(await addStaffBookingNote(source, id, note, { id: req.user?.sub, email: req.user?.email }));
    } catch (err) { next(err); }
});

/**
 * Send a flight's confirmation (or e-ticket) email again, to the contact address the booking
 * was made with. Staff cannot redirect it to another address from here.
 */
router.post('/bookings/flight_bookings/:id/resend-confirmation', requirePermission('bookings.modify'), async (req, res, next) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        // Loaded late: the mailer pulls in the PDF renderer, which this router has no other use for.
        const { sendFlightConfirmationEmail } = await import('@/lib/email/flightConfirmation');
        const result = await sendFlightConfirmationEmail(id, { resend: true });
        if (!result.success) throw new AppError(422, result.error ?? 'The email could not be sent.', 'EMAIL_NOT_SENT');
        await logAdminAction({ action: 'confirmation_resent', adminId: req.user?.sub, adminEmail: req.user?.email,
            actorRole: req.user?.role, targetId: id }).catch(() => undefined);
        res.json({ sent: true });
    } catch (err) { next(err); }
});

// ── Airline schedule changes (Duffel airline-initiated changes) ───────────────
const staffActor = (req: Request) => ({ id: req.user?.sub, email: req.user?.email, role: req.user?.role });

router.get('/schedule-changes', requirePermission('bookings.view'), async (req, res, next) => {
    try {
        const { state, brand, page } = z.object({
            state: z.enum(changeStates).default('open'),
            brand: staffBrand.default('All'),
            page: z.coerce.number().int().min(1).max(100000).default(1),
        }).parse(req.query);
        res.set('Cache-Control', 'no-store').json(await listScheduleChanges(state, brand, page));
    } catch (err) { next(err); }
});

/** Ask Duffel for one booking's changes — for when the webhook never arrived. Reads only. */
router.post('/schedule-changes/sync', requirePermission('bookings.view'), async (req, res, next) => {
    try {
        const { flightBookingId } = z.object({ flightBookingId: z.string().uuid() }).strict().parse(req.body ?? {});
        res.json(await syncChangesForBooking(flightBookingId, staffActor(req)));
    } catch (err) { next(err); }
});

/** Accept the airline's new itinerary. Irreversible at the airline. */
router.post('/schedule-changes/:id/accept', requirePermission('bookings.modify'), async (req, res, next) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        const { note } = z.object({ note: z.string().trim().max(500).optional() }).strict().parse(req.body ?? {});
        res.json(await acceptScheduleChange(id, staffActor(req), note));
    } catch (err) { next(err); }
});

/** Close a change that was handled another way. A note is required so the next person knows how. */
router.post('/schedule-changes/:id/resolve', requirePermission('bookings.modify'), async (req, res, next) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        const { note } = z.object({ note: z.string().trim().min(3).max(500) }).strict().parse(req.body ?? {});
        res.json(await resolveScheduleChange(id, staffActor(req), note));
    } catch (err) { next(err); }
});

router.get('/bookings/:source/:id/history', requirePermission('bookings.view'), async (req, res, next) => {
    try {
        const { source, id } = z.object({ source: z.enum(bookingSources), id: z.string().uuid() }).parse(req.params);
        res.set('Cache-Control', 'no-store').json(await bookingHistory(source, id));
    } catch (err) { next(err); }
});

router.get('/bookings/bookings/:id/earnings', requirePermission('bookings.view'), requirePermission('reports.view'), async (req, res, next) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        res.set('Cache-Control', 'no-store').json(await readHotelEarnings(id, readBrand(req.query.brand)));
    } catch (err) { next(err); }
});

router.get('/bookings/flight_bookings/:id/duffel-order', requirePermission('bookings.view'), async (req, res, next) => {
    try {
        res.set('Cache-Control', 'no-store');
        res.json(await readStaffDuffelOrder(z.string().uuid().parse(req.params.id)));
    } catch (err) { next(err); }
});

router.get('/stripe/activity', requirePermission('payments.view'), async (req, res, next) => {
    try {
        const activity = await stripeActivity(activityQuery.parse(req.query));
        res.set('Cache-Control', 'no-store').json(activity);
    } catch (err) { next(err); }
});

const paymentListQuery = z.object({
    brand: staffBrand.optional(),
    search:        z.string().trim().min(1).max(200).optional(),
    product:       z.enum(['hotel', 'flight', 'golf', 'unknown']).optional(),
    bookingStatus: z.string().trim().max(60).optional(),
    currency:      z.string().trim().length(3).optional(),
    provider:      z.string().trim().max(40).optional(),
    from:          z.string().datetime().optional(),
    to:            z.string().datetime().optional(),
    limit:         z.coerce.number().int().min(1).max(100).optional(),
    page:          z.coerce.number().int().min(1).optional(),
});

/** GET /api/v2/admin/payments — one page of the payment table, filtered in the database. */
router.get('/payments', requirePermission('payments.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const q = paymentListQuery.parse(req.query);
        res.json({ success: true, ...(await adminPaymentsService.list({
            ...q,
            from: q.from ? new Date(q.from) : undefined,
            to:   q.to   ? new Date(q.to)   : undefined,
        })) });
    } catch (err) { next(err); }
});

/**
 * GET /api/v2/admin/payments/:paymentIntentId — every internal record of one payment.
 *
 * A list rather than an object: two records for one PaymentIntent is the double-write an
 * investigation is looking for, so the route reports it instead of choosing a winner.
 */
router.get('/payments/:paymentIntentId', requirePermission('payments.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.paymentIntentId ?? '').trim();
        if (!id) throw new AppError(400, 'A payment intent id is required.', 'VALIDATION_ERROR');

        const result = await adminPaymentsService.sources(id);
        if (!result.sources.length) {
            // Not an error. A PaymentIntent that exists in Stripe and nowhere here is the
            // Unrecorded Reservation of ADR-0026 — the most important thing this page can say.
            return res.status(404).json({
                success: false,
                error: 'NOT_RECORDED',
                message: 'No internal record references this payment.',
                paymentIntentId: id,
            });
        }
        res.json({ success: true, ...result });
    } catch (err) { next(err); }
});

/**
 * GET /api/v2/admin/payments/:paymentIntentId/evidence — everything knowable, with provenance.
 *
 * Every item says how it is known: verified with the provider just now, recorded from the
 * provider at the time, our own row, or looked for and not found. Nothing in the response
 * asserts that a service was delivered — see ADR-0003.
 */
router.get('/payments/:paymentIntentId/evidence', requirePermission('payments.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.paymentIntentId ?? '').trim();
        if (!id) throw new AppError(400, 'A payment intent id is required.', 'VALIDATION_ERROR');

        const pack = await paymentEvidenceService.gather(id);
        // Who looked at a customer's payment evidence is itself auditable (§14), and a failure
        // to write that line must not withhold the evidence from the person investigating.
        await adminSettingsService.logAction({
            action: 'payment_evidence_viewed',
            adminId: req.user?.sub,
            adminEmail: req.user?.email,
            targetId: id,
        }).catch(() => undefined);

        res.json({ success: true, ...pack });
    } catch (err) { next(err); }
});

// No blanket role gate below this point (#139). Every route in this file names the permission
// it needs, which is the whole of the console's premise: what someone may do is decided by
// what they have been granted, not by what they are called. A route added here without a
// permission is caught by adminRoutePermissionAudit.test.ts rather than defaulting to open —
// which is the protection the blanket check used to provide, and the only reason it could go.

router.get('/staff/:userId/sessions', requirePermission('staff.manage'), async (req, res, next) => {
    try {
        const userId = z.string().uuid().parse(req.params.userId);
        const sessions = await prisma.staff_sessions.findMany({
            where: { user_id: userId, expires_at: { gt: new Date() } },
            select: { id: true, created_at: true, expires_at: true, user_agent: true },
            orderBy: { created_at: 'desc' },
        });
        res.set('Cache-Control', 'no-store').json({ sessions });
    } catch (err) { next(err); }
});

router.delete('/staff/:userId/sessions/:sessionId', requirePermission('staff.manage'), async (req, res, next) => {
    try {
        const { userId, sessionId } = z.object({ userId: z.string().uuid(), sessionId: z.string().uuid() }).parse(req.params);
        const removed = await prisma.staff_sessions.deleteMany({ where: { user_id: userId, id: sessionId } });
        if (!removed.count) throw new AppError(404, 'Session not found', 'NOT_FOUND');
        const actor = req.user!;
        void logAdminAction({ action: 'staff_session_revoked', adminId: actor.sub, actorRole: actor.role,
            targetId: userId, details: { sessionId } });
        res.status(204).end();
    } catch (err) { next(err); }
});

/**
 * What the team sends to cancel on a customer's behalf.
 *
 * Older clients can send refundInFull. A discretionary balance now requires an approved refund.
 */
const adminCancelBody = z.object({
    refundInFull:   z.boolean().optional().default(false),
    reason:         z.string().trim().max(500).optional(),
    /** Duffel prices a flight cancellation first; this is that quote's id. */
    cancellationId: z.string().trim().max(120).optional(),
});

/** Query for the webhook delivery list. */
const webhookListQuery = z.object({
    stuck:     z.coerce.boolean().optional(),
    eventType: z.string().trim().max(80).optional(),
    reference: z.string().trim().max(120).optional(),
    limit:     z.coerce.number().int().min(1).max(200).optional(),
    page:      z.coerce.number().int().min(1).optional(),
});

// ── GET /api/admin/stats ──────────────────────────────────────────────────────

router.get('/stats', requirePermission('dashboard.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (req.query.brand !== undefined) {
            const brand = readBrand(req.query.brand);
            const totals = await brandSalesTotals(brand);
            if (brand !== 'All') return res.json(totals);
            const [activeUsers, hotelDeals] = await Promise.all([prisma.users.count(), prisma.hotel_deals.count()]);
            return res.json({ ...totals, activeUsers, hotelDeals });
        }
        const [bookingCount, userCount, hotelDeals, revenue] = await Promise.all([
            (prisma as any).bookings.count().catch(async () => {
                const rows = await prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::int AS count FROM bookings`;
                return Number(rows[0]?.count ?? 0);
            }),

            (prisma as any).users.count().catch(async () => {
                const rows = await prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::int AS count FROM users`;
                return Number(rows[0]?.count ?? 0);
            }),

            (prisma as any).hotel_deals.count().catch(async () => {
                const rows = await prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::int AS count FROM hotel_deals`;
                return Number(rows[0]?.count ?? 0);
            }),

            // Revenue comes from the service rather than a SUM here, because the figure has
            // to be in one currency to mean anything. This endpoint used to return
            // `SUM(total_price) WHERE status = 'confirmed'` across every booking regardless
            // of what it was charged in, which added PHP to USD and called the result money.
            // The service locks each booking to its recorded rate, reports USD, and counts
            // the ones it could not convert instead of quietly dropping them.
            //
            // Degrades to zero rather than failing the whole card: a dashboard that shows no
            // revenue is worse than one that shows none of anything.
            adminRevenueService.read({}).catch(() => ({ stats: { totalRevenue: 0 }, currency: 'USD' })),
        ]);

        // These field names are a contract, not a preference: app-v2's `AdminStats`
        // interface in admin/(dashboard)/overview/page.tsx declares exactly these five, and
        // the page calls `.toLocaleString()` on four of them without checking. Returning
        // `bookingCount`/`revenue`/`userCount` — as this did — left every field undefined,
        // and the page died on `Cannot read properties of undefined` with a 200 in the
        // network tab. Rename either side and the overview white-screens again.
        return res.json({
            totalBookings: bookingCount,
            totalRevenue:  revenue.stats.totalRevenue,
            activeUsers:   userCount,
            hotelDeals,
            currency:      revenue.currency,
        });
    } catch (err) {
        next(err);
    }
});

// ── GET /api/admin/users ─────────────────────────────────────────────────────

router.get('/users', requirePermission('users.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const email = z.string().trim().min(1).transform(normaliseEmail).optional().parse(req.query.email);
        // For legacy case variants, invitations prefer the normalized address, then the oldest account.
        const selection = email === undefined
            ? Prisma.sql`ORDER BY created_at DESC LIMIT 500`
            : Prisma.sql`WHERE lower(email) = ${email}
                         ORDER BY (email = ${email}) DESC, created_at ASC, id ASC LIMIT 1`;
        const rows = await prisma.$queryRaw<Pick<UserRow, 'id' | 'email' | 'first_name' | 'last_name' | 'role' | 'banned_at' | 'created_at'>[]>`
            SELECT id, email, first_name, last_name, role, banned_at, created_at
            FROM users
            ${selection}
        `;

        const users = rows.map(u => ({
            id:        u.id,
            fullName:  [u.first_name, u.last_name].filter(Boolean).join(' ') || publicEmail(u.email)?.split('@')[0] || 'No email on file',
            email:     publicEmail(u.email),
            role:      u.role ?? 'user',
            isBanned:  !!u.banned_at,
            createdAt: u.created_at,
        }));

        return res.set('Cache-Control', 'no-store').json({ users, total: users.length });
    } catch (err) {
        next(err);
    }
});

// ── POST /api/admin/users/:id/ban ────────────────────────────────────────────

router.post('/users/:id/ban', requirePermission('users.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const actor = req.user!;
        await orAccountNotFound(suspendUser(req.params.id));
        void logAdminAction({
            action:     'suspend_user',
            adminId:    actor.sub,
            adminEmail: actor.email,
            targetId:   req.params.id,
        });
        return res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

// ── POST /api/admin/users/:id/unban ──────────────────────────────────────────

router.post('/users/:id/unban', requirePermission('users.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        const actor = req.user!;
        await orAccountNotFound(prisma.users.update({
            where: { id },
            data:  { banned_at: null },
        }));
        void logAdminAction({
            action:     'reactivate_user',
            adminId:    actor.sub,
            adminEmail: actor.email,
            targetId:   id,
        });
        return res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

// ── POST /api/admin/users/:id/promote ────────────────────────────────────────

/**
 * Change an account's role.
 *
 * The rule lives in `validateRoleChange` so it can be read and tested without a session.
 * This route used to coerce instead of validate — `role === 'admin' || role === 'user' ?
 * role : 'admin'` — so any value it did not recognise granted administrator, a typo
 * included. It also let an admin demote themselves, which locks them out of the console
 * with nothing left that can let them back in.
 *
 * Recorded either way: who changed whose role, and to what.
 */
router.post('/users/:id/promote', requirePermission('staff.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const actor = req.user!;
        const change = validateRoleChange({
            actorId:  actor.sub,
            targetId: req.params.id,
            newRole:  (req.body as { role?: unknown })?.role,
        });
        if (!change.ok) {
            throw new AppError(400, change.error, 'VALIDATION_ERROR');
        }

        await orAccountNotFound(prisma.users.update({
            where: { id: change.targetId },
            data:  { role: change.newRole },
        }));

        void logAdminAction({
            action:     'promote_user',
            adminId:    actor.sub,
            adminEmail: actor.email,
            targetId:   change.targetId,
            details:    { newRole: change.newRole },
        });

        await createNotification(
            'User role changed',
            // Named rather than "promoted" or "demoted": which of the two it is depends
            // on where the account started, and the log should not guess.
            `User ${change.targetId} is now ${roleLabel(change.newRole)} (changed by ${actor.email}).`,
        );

        return res.json({ ok: true, role: change.newRole });
    } catch (err) {
        next(err);
    }
});

// ── GET /api/admin/customers ──────────────────────────────────────────────────

router.get('/customers', requirePermission('users.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const brand = readBrand(req.query.brand);
        const rows = await prisma.$queryRaw<any[]>`
            SELECT
                u.id,
                u.email,
                u.first_name,
                u.last_name,
                u.banned_at,
                u.created_at,
                COUNT(b.id)::int          AS total_bookings,
                COALESCE(SUM(b.total_price), 0)::float AS total_spend,
                MAX(b.created_at)         AS last_booking
            FROM users u
            LEFT JOIN (
                SELECT id,user_id,total_price,created_at,source_brand,coalesce(booking_reference,booking_id) AS ref FROM bookings
                UNION ALL SELECT id,user_id,total_price,created_at,source_brand,booking_reference FROM flight_bookings
                UNION ALL SELECT id,user_id,total,created_at,source_brand,reference FROM golf_bookings
            ) b ON b.user_id = u.id
                ${brand === 'All' ? Prisma.empty : Prisma.sql`AND ${recordBrand(Prisma.sql`b.source_brand`, Prisma.sql`b.ref`)}=${brand}`}
            ${brand === 'All' ? Prisma.empty : Prisma.sql`WHERE u.id IN (SELECT user_id FROM staff_booking_brands owned WHERE owned.brand=${brand}
                UNION SELECT user_id FROM support_conversations c WHERE ${recordBrand(Prisma.sql`c.source_brand`)}=${brand})`}
            GROUP BY u.id, u.email, u.first_name, u.last_name, u.banned_at, u.created_at
            ORDER BY total_spend DESC NULLS LAST, u.created_at DESC
            LIMIT 500
        `;

        const customers = rows.map(r => ({
            id:            r.id,
            name:          [r.first_name, r.last_name].filter(Boolean).join(' ') || publicEmail(r.email)?.split('@')[0] || 'No email on file',
            email:         publicEmail(r.email),
            status:        r.banned_at ? 'banned' : 'active',
            totalBookings: Number(r.total_bookings ?? 0),
            totalSpend:    Number(r.total_spend ?? 0),
            lastBooking:   r.last_booking ?? null,
            joined:        r.created_at,
        }));

        return res.json({ customers, total: customers.length });
    } catch (err) {
        next(err);
    }
});

/** One customer: profile, bookings, support chats, price alerts, saved trips and promo codes used. */
router.get('/customers/:id/profile', requirePermission('users.view'), async (req, res, next) => {
    try { res.set('Cache-Control', 'no-store').json(await customerProfile(z.string().uuid().parse(req.params.id))); }
    catch (err) { next(err); }
});

// ── Promo codes ────────────────────────────────────────────────────────────────
const voucherActor = (req: Request) => ({ id: req.user?.sub, email: req.user?.email, role: req.user?.role });

router.post('/vouchers', requirePermission('content.manage'), async (req, res, next) => {
    try { res.status(201).json(await createVoucher(voucherInput.parse(req.body ?? {}), voucherActor(req))); }
    catch (err) { next(err); }
});

router.patch('/vouchers/:id', requirePermission('content.manage'), async (req, res, next) => {
    try { res.json(await updateVoucher(z.string().uuid().parse(req.params.id), voucherUpdate.parse(req.body ?? {}), voucherActor(req))); }
    catch (err) { next(err); }
});

router.delete('/vouchers/:id', requirePermission('content.manage'), async (req, res, next) => {
    try { res.json(await deleteVoucher(z.string().uuid().parse(req.params.id), voucherActor(req))); }
    catch (err) { next(err); }
});

// ── POST /api/admin/customers ─────────────────────────────────────────────────

router.post('/customers', requirePermission('users.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { action, userId } = req.body as { action: string; userId: string };
        if (!action || !userId) throw new AppError(400, 'action and userId are required', 'VALIDATION_ERROR');
        const actor = req.user!;

        if (action === 'ban') {
            await orAccountNotFound(suspendUser(userId));
            void logAdminAction({ action: 'suspend_user', adminId: actor.sub, adminEmail: actor.email, targetId: userId });
            return res.json({ success: true });
        }
        if (action === 'unban') {
            await orAccountNotFound(prisma.users.update({ where: { id: userId }, data: { banned_at: null } }));
            void logAdminAction({ action: 'reactivate_user', adminId: actor.sub, adminEmail: actor.email, targetId: userId });
            return res.json({ success: true });
        }
        if (action === 'hard_delete') {
            const actor = req.user!;
            // The row is gone after this — captured from the delete's own return rather than a
            // second read, since `email` would otherwise be unrecoverable from the log later.
            //
            // Both wrappers, and in this order: a delete refused because the account still
            // invited somebody (#144) throws here and writes no audit row, which is right —
            // nothing was deleted to record.
            const deleted = await orAccountReferenced(
                orAccountNotFound(prisma.users.delete({ where: { id: userId } })),
            );
            void logAdminAction({
                action: 'customer_hard_deleted', adminId: actor.sub, adminEmail: actor.email,
                targetId: userId, previousValue: { email: deleted.email, role: deleted.role },
            });
            return res.json({ success: true });
        }

        throw new AppError(400, `Unknown action: ${action}`, 'VALIDATION_ERROR');
    } catch (err) {
        next(err);
    }
});

// ── GET /api/admin/deals ─────────────────────────────────────────────────────

router.get('/deals', requirePermission('content.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const tab    = typeof req.query.tab    === 'string' ? req.query.tab    : 'vouchers';
        const search = typeof req.query.q      === 'string' ? req.query.q.trim() : '';
        const page   = Math.max(1, parseInt((req.query.page as string) ?? '1', 10));
        const limit  = 25;
        const offset = (page - 1) * limit;

        if (tab === 'vouchers') {
            const [items, total] = await Promise.all([
                search
                    ? prisma.$queryRaw<any[]>`SELECT * FROM vouchers WHERE code ILIKE ${'%' + search + '%'} OR description ILIKE ${'%' + search + '%'} ORDER BY valid_until DESC LIMIT ${limit} OFFSET ${offset}`
                    : prisma.$queryRaw<any[]>`SELECT * FROM vouchers ORDER BY valid_until DESC LIMIT ${limit} OFFSET ${offset}`,
                search
                    ? prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::int AS count FROM vouchers WHERE code ILIKE ${'%' + search + '%'} OR description ILIKE ${'%' + search + '%'}`
                    : prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::int AS count FROM vouchers`,
            ]);
            return res.json({ items, total: Number(total[0]?.count ?? 0), page });
        }

        if (tab === 'flight_deals') {
            const [items, total] = await Promise.all([
                search
                    ? prisma.$queryRaw<any[]>`SELECT * FROM flight_deals WHERE origin ILIKE ${'%' + search + '%'} OR destination ILIKE ${'%' + search + '%'} ORDER BY updated_at DESC LIMIT ${limit} OFFSET ${offset}`
                    : prisma.$queryRaw<any[]>`SELECT * FROM flight_deals ORDER BY updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
                search
                    ? prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::int AS count FROM flight_deals WHERE origin ILIKE ${'%' + search + '%'} OR destination ILIKE ${'%' + search + '%'}`
                    : prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::int AS count FROM flight_deals`,
            ]);
            return res.json({ items, total: Number(total[0]?.count ?? 0), page });
        }

        if (tab === 'hotel_deals') {
            const [items, total] = await Promise.all([
                search
                    ? prisma.$queryRaw<any[]>`SELECT * FROM hotel_deals WHERE name ILIKE ${'%' + search + '%'} OR destination ILIKE ${'%' + search + '%'} ORDER BY updated_at DESC NULLS LAST LIMIT ${limit} OFFSET ${offset}`
                    : prisma.$queryRaw<any[]>`SELECT * FROM hotel_deals ORDER BY updated_at DESC NULLS LAST LIMIT ${limit} OFFSET ${offset}`,
                search
                    ? prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::int AS count FROM hotel_deals WHERE name ILIKE ${'%' + search + '%'} OR destination ILIKE ${'%' + search + '%'}`
                    : prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::int AS count FROM hotel_deals`,
            ]);
            return res.json({ items, total: Number(total[0]?.count ?? 0), page });
        }

        throw new AppError(400, `Unknown tab: ${tab}`, 'VALIDATION_ERROR');
    } catch (err) {
        next(err);
    }
});

// ── POST /api/admin/deals ─────────────────────────────────────────────────────

router.post('/deals', requirePermission('content.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { action, id, ...body } = req.body as any;
        if (!action) throw new AppError(400, 'action is required', 'VALIDATION_ERROR');

        // The legacy back office's actions, now through the validated voucher service.
        const actor = { id: req.user?.sub, email: req.user?.email, role: req.user?.role };
        if (action === 'create_voucher') {
            const row = await createVoucher(voucherInput.parse({
                code: body.code, description: body.description ?? '', discountType: body.discount_type ?? 'percent',
                discountValue: Number(body.discount_value),
                minBookingAmount: body.min_booking_amount ? Number(body.min_booking_amount) : null,
                usageLimit: body.usage_limit ? Number(body.usage_limit) : null, validUntil: body.valid_until,
            }), actor);
            return res.json({ success: true, item: row });
        }

        if (action === 'toggle_voucher') {
            if (!id) throw new AppError(400, 'id is required', 'VALIDATION_ERROR');
            const current = await prisma.vouchers.findUnique({ where: { id }, select: { active: true } });
            if (!current) throw new AppError(404, 'Voucher not found', 'NOT_FOUND');
            const row = await updateVoucher(id, { active: !current.active }, actor);
            return res.json({ success: true, active: row.active });
        }

        if (action === 'delete_voucher') {
            if (!id) throw new AppError(400, 'id is required', 'VALIDATION_ERROR');
            await deleteVoucher(id, actor);
            return res.json({ success: true });
        }

        throw new AppError(400, `Unknown action: ${action}`, 'VALIDATION_ERROR');
    } catch (err) {
        next(err);
    }
});

// ── GET /api/admin/revenue ───────────────────────────────────────────────────
// What each booking earned and what it cost to take. app-v2's revenue screen has been
// calling this since it was written; it did not exist until now.
router.get('/revenue', requirePermission('reports.view'), async (req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminRevenueService.read({ page: req.query.page, pageSize: req.query.pageSize })); }
    catch (err) { next(err); }
});

// ── POST /api/admin/communication/send ───────────────────────────────────────
// Send an email blast to all users, or to a single user when userId is provided.

router.post('/communication/send', requirePermission('communication.send'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { subject, body: htmlBody, userId } = req.body as {
            subject: string;
            body: string;
            userId?: string;
        };

        if (!subject?.trim()) throw new AppError(400, 'subject is required', 'VALIDATION_ERROR');
        if (!htmlBody?.trim()) throw new AppError(400, 'body is required', 'VALIDATION_ERROR');

        if (!mailConfigured()) throw new AppError(503, 'Email service not configured', 'SERVICE_UNAVAILABLE');

        let recipients: string[] = [];
        if (userId) {
            const user = await prisma.$queryRaw<{ email: string }[]>`SELECT email FROM users WHERE id = ${userId}::uuid LIMIT 1`;
            if (!user.length) throw new AppError(404, 'User not found', 'NOT_FOUND');
            recipients = [user[0].email].filter(isDeliverableEmail);
        } else {
            // Fetch all non-banned user emails
            const rows = await prisma.$queryRaw<{ email: string }[]>`
                SELECT email FROM users WHERE banned_at IS NULL ORDER BY created_at DESC LIMIT 2000
            `;
            recipients = rows.map(r => r.email).filter(isDeliverableEmail);
        }

        if (!recipients.length) return res.json({ ok: true, sent: 0, message: 'No recipients' });

        // One email per recipient. SMTP has no batch call, so `sendBulk` sends a few at a time
        // through the pool, under SMTP_MAX_CONNECTIONS and SMTP_RATE_PER_SECOND — set those to the
        // provider's limits, or a blast to 2,000 people finds them. On Resend it still batches.
        const { sent, failed } = await sendBulk(recipients, {
            from:    'CheapestGo <no-reply@mail.cheapestgo.com>',
            subject,
            html:    htmlBody,
        });
        // The first few reasons, not 2,000 copies of the same one.
        const errors = failed.slice(0, 20).map(f => `${f.to}: ${f.error.slice(0, 200)}`);

        return res.json({ ok: true, sent, total: recipients.length, failed: failed.length || undefined, errors: errors.length ? errors : undefined });
    } catch (err) {
        next(err);
    }
});

// ─── C5: the list-and-edit screens, ported from v1 ────────────────────────────
//
// Routing only. Every rule below lives in AdminContentService and every write in
// AdminContentRepository (Layer Contract) — which is the shape the rest of this file is being
// moved towards, slice by slice.

router.get('/destinations', requirePermission('content.view'), async (req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminContentService.listDestinations(req.query)) }); }
    catch (err) { next(err); }
});

router.post('/destinations', requirePermission('content.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const body = req.body ?? {};
        switch (body.action) {
            case 'create':
                return res.status(201).json({ success: true, data: await adminContentService.createDestination(body) });
            case 'update':
                return res.json({ success: true, data: await adminContentService.updateDestination(body) });
            case 'delete':
                return res.json({ success: true, ...(await adminContentService.deleteDestinations(body)) });
            default:
                return res.status(400).json({ success: false, error: `Unknown action: ${body.action}` });
        }
    } catch (err) { next(err); }
});

router.get('/saved-trips', requirePermission('users.view'), async (req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminContentService.listSavedTrips(req.query)) }); }
    catch (err) { next(err); }
});

router.post('/saved-trips', requirePermission('users.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const body = req.body ?? {};
        if (body.action !== 'delete') {
            return res.status(400).json({ success: false, error: `Unknown action: ${body.action}` });
        }
        res.json({ success: true, ...(await adminContentService.deleteSavedTrips(body)) });
    } catch (err) { next(err); }
});

router.get('/price-alerts', requirePermission('users.view'), async (req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminContentService.listPriceAlerts(req.query)) }); }
    catch (err) { next(err); }
});

router.post('/price-alerts', requirePermission('users.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminContentService.actOnPriceAlerts(req.body ?? {})) }); }
    catch (err) { next(err); }
});

router.get('/notifications', requirePermission('notifications.view'), async (_req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminContentService.listNotifications()); }
    catch (err) { next(err); }
});

router.post('/notifications', requirePermission('notifications.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminContentService.actOnNotifications(req.body ?? {})); }
    catch (err) { next(err); }
});

// ─── C5: settings, search, brand view and supplier health ────────────────────

const managePricing = requirePermission('system_settings.manage', async req =>
    ['admin', 'super_admin'].includes(req.user!.role));

router.get('/settings/hotel-markup', managePricing, async (req, res, next) => {
    try {
        const scope = readBrand(req.query.brand);
        const brands = markupBrands.filter(brand => scope === 'All' || scope === brand);
        const settings = await Promise.all(brands.map(async brand => ({ brand, enabled: await hotelMarkupEnabled(brand) })));
        res.set('Cache-Control', 'no-store').json({ settings });
    } catch (err) { next(err); }
});

router.patch('/settings/hotel-markup', managePricing, async (req, res, next) => {
    try {
        const { brand, enabled } = z.object({ brand: z.enum(markupBrands), enabled: z.boolean() }).strict().parse(req.body);
        await prisma.$transaction(async tx => {
            await tx.hotel_markup_settings.upsert({ where: { brand }, create: { brand, enabled }, update: { enabled } });
            await logAdminAction({
                action: 'set_hotel_markup', adminId: req.user!.sub, actorRole: req.user!.role,
                targetId: brand, newValue: { enabled },
            }, tx);
        });
        res.json({ brand, enabled });
    } catch (err) { next(err); }
});

// ── Markup rules ───────────────────────────────────────────────────────────────
// Who may change prices: the same people who may switch the hotel markup.
const pricingActor = (req: Request) => ({ id: req.user?.sub, email: req.user?.email, role: req.user?.role });

router.get('/pricing/markup-rules', managePricing, async (_req, res, next) => {
    try { res.set('Cache-Control', 'no-store').json(await listMarkupRules()); }
    catch (err) { next(err); }
});

router.post('/pricing/markup-rules', managePricing, async (req, res, next) => {
    try {
        const { enabled, ...rest } = (req.body ?? {}) as Record<string, unknown>;
        const input = ruleInput.parse(rest);
        res.status(201).json(await createMarkupRule({ ...input, enabled: z.boolean().optional().parse(enabled) }, pricingActor(req)));
    } catch (err) { next(err); }
});

router.patch('/pricing/markup-rules/:id', managePricing, async (req, res, next) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        const { enabled, ...rest } = (req.body ?? {}) as Record<string, unknown>;
        const input = ruleInput.innerType().partial().parse(rest);
        res.json(await updateMarkupRule(id, { ...input, enabled: z.boolean().optional().parse(enabled) }, pricingActor(req)));
    } catch (err) { next(err); }
});

router.post('/pricing/markup-preview', managePricing, async (req, res, next) => {
    try { res.json(await previewMarkup(previewInput.parse(req.body ?? {}))); }
    catch (err) { next(err); }
});

// ── Partner sign-ins: OAuth apps and linked partner accounts ─────────────────
router.get('/platform/connections', managePricing, async (_req, res, next) => {
    try { res.set('Cache-Control', 'no-store').json(await platformConnections()); }
    catch (err) { next(err); }
});

router.patch('/platform/oauth-clients/:clientId', managePricing, async (req, res, next) => {
    try {
        const clientId = z.string().trim().min(1).max(200).parse(req.params.clientId);
        const { active } = z.object({ active: z.boolean() }).strict().parse(req.body ?? {});
        res.json(await setOauthClientActive(clientId, active, { id: req.user?.sub, email: req.user?.email, role: req.user?.role }));
    } catch (err) { next(err); }
});

router.get('/settings', requirePermission('system_settings.manage'), async (_req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, settings: await adminSettingsService.getSettings() }); }
    catch (err) { next(err); }
});

router.post('/settings', requirePermission('system_settings.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const result = await adminSettingsService.saveSettings(req.body?.settings);
        await adminSettingsService.logAction({
            action: 'update_settings',
            adminId: req.user?.sub,
            adminEmail: req.user?.email,
            details: { keys: Object.keys(req.body?.settings ?? {}) },
        });
        res.json({ success: true, ...result });
    } catch (err) { next(err); }
});

router.get('/search', requirePermission('dashboard.view'), async (req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminSettingsService.search(String(req.query.q ?? ''))); }
    catch (err) { next(err); }
});

router.get('/tgx-health', requirePermission('suppliers.view'), async (_req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminSettingsService.travelgateHealth()); }
    catch (err) { next(err); }
});

/**
 * GET /api/v2/admin/travelgatex — the supplier page.
 *
 * app-v2 has called this since the port and it was never written, so that page has always shown
 * Not Found. Wider than /tgx-health above: that one says whether OTV is answering, this says what
 * we have sold through them. Both read the same health check, so the two cannot disagree.
 */
router.get('/travelgatex', requirePermission('suppliers.view'), async (_req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminTravelgatexService.overview()); }
    catch (err) { next(err); }
});

/**
 * Run the supplier canary now, from the settings screen's "Check now".
 *
 * The same check the scheduled job runs, reached with a session instead of the cron secret —
 * which is why the probe lives in the service rather than in either route. It can switch
 * stays maintenance on or off, so the response carries the resulting flag.
 */
router.get('/supplier-health', requirePermission('suppliers.manage'), async (_req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminSettingsService.runSupplierHealthCheck()); }
    catch (err) { next(err); }
});

/**
 * POST /api/v2/admin/brand  { brand }
 *
 * Which brand's data the back office is looking at. The queue and the booking lists are
 * deliberately blind to brand (ADR-0030); everything else is filtered by this.
 *
 * "GeomeeGo" is accepted alongside "AirangGo", its name until the 2026-09 rebrand: an admin page
 * loaded before the rename can still send the old value, and refusing it would fail the switch
 * with no explanation.
 */
const ADMIN_BRANDS = ['CheapestGo', 'AirangGo', 'GeomeeGo', 'all'];

router.post('/brand', requirePermission('system_settings.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const brand = String(req.body?.brand ?? '');
        if (!ADMIN_BRANDS.includes(brand)) {
            return res.status(400).json({ success: false, error: 'Invalid brand' });
        }
        // Readable by the admin screens, which show which brand is active — it selects a view,
        // it grants nothing, and every endpoint behind it still checks the caller's role.
        res.cookie('admin_brand_view', brand, {
            path:     '/',
            httpOnly: false,
            sameSite: 'lax',
            maxAge:   30 * 24 * 60 * 60 * 1000,
        });
        res.json({ success: true, brand });
    } catch (err) { next(err); }
});

/**
 * POST /api/v2/admin/run-cron  { cron }
 *
 * Runs one scheduled job now, from the back office (C5, ported from v1). Useful when a nightly
 * job failed and nobody wants to wait until tomorrow to find out whether the fix worked.
 *
 * An allowlist rather than a free-form name: this endpoint turns an admin session into the
 * authority to call any cron, and a cron is a supplier account. The list is also the honest
 * inventory of what an admin may trigger — jobs that cost money per call are absent from it.
 *
 * Called over HTTP against this same process rather than by importing the handler, so the job
 * runs through its own auth, rate limit and error handling exactly as the scheduler runs it.
 */


router.post('/run-cron', requirePermission('system_settings.manage'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const cron = String(req.body?.cron ?? '');
        if (!RUNNABLE_CRONS.has(cron)) {
            return res.status(400).json({ success: false, error: 'Unknown cron job' });
        }

        const secret = process.env.CRON_SECRET;
        if (!secret) {
            return res.status(500).json({ success: false, error: 'CRON_SECRET not configured on this environment' });
        }

        const base = `${req.protocol}://${req.get('host')}`;
        const started = Date.now();
        const result = await fetch(`${base}/api/v2/cron/${cron}`, {
            headers: { Authorization: `Bearer ${secret}` },
            // Long-running by design: a catalog job is minutes, not seconds.
            signal: AbortSignal.timeout(290_000),
        });
        const body = await result.json().catch(() => ({}));

        await adminSettingsService.logAction({
            action: 'run_cron',
            adminId: req.user?.sub,
            adminEmail: req.user?.email,
            targetId: cron,
            details: { status: result.status, ms: Date.now() - started },
        });

        res.status(result.ok ? 200 : 502).json({
            success: result.ok,
            cron,
            ms: Date.now() - started,
            result: body,
        });
    } catch (err) { next(err); }
});

/**
 * GET  /api/v2/admin/stripe          what the processor holds and has done lately
 * POST /api/v2/admin/stripe directs legacy clients to the approval workflow.
 */
router.get('/stripe', requirePermission('payments.view'), async (_req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminStripeService.overview()) }); }
    catch (err) { next(err); }
});

router.post('/stripe', executePermission, (_req, res) => {
    res.status(409).json({ error: 'REFUND_REQUEST_REQUIRED', message: 'Create a refund request and execute its approved ID.' });
});

// ─── Cancellations: the team on the customer's own path ───────────────────────
//
// ADR-0004. These call the same service method the traveller's own Cancel button calls, with an
// `admin` on it. Discretionary refunds above the cancellation terms use the refund queue.

/**
 * GET /api/v2/admin/bookings/hotel/:reference/cancel-preview — what cancelling would return.
 *
 * Read-only, and the thing an agent needs before they can answer the customer: what the recorded
 * terms give back, the penalty, and the deadline it was judged against.
 */
router.get('/bookings/hotel/:reference/cancel-preview', requirePermission('bookings.cancel'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const reference = String(req.params.reference ?? '').trim();
        if (!reference) throw new AppError(400, 'A booking reference is required.', 'VALIDATION_ERROR');
        res.json(await hotels.getCancelPreview(reference, req.user?.sub ?? '', undefined, true));
    } catch (err) { next(err); }
});

/**
 * POST /api/v2/admin/bookings/hotel/:reference/cancel — cancel a stay for a customer.
 *
 * The supplier is asked first and the money moves only if it agrees, which is the order the
 * customer's own cancellation uses: refunding a guest whose room the supplier still holds costs
 * us the room (ADR-0023).
 */
router.post('/bookings/hotel/:reference/cancel', requirePermission('bookings.cancel'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const reference = String(req.params.reference ?? '').trim();
        if (!reference) throw new AppError(400, 'A booking reference is required.', 'VALIDATION_ERROR');
        const body = adminCancelBody.parse(req.body ?? {});

        if (body.refundInFull) throw new AppError(409,
            'Cancel under the booking terms, then request any additional refund through the refund queue.', 'REFUND_REQUEST_REQUIRED');
        const result = await hotels.cancelBooking({
            bookingRef: reference,
            // Ignored while `admin` is set: the service takes the refund's owner from the booking.
            userId:     req.user?.sub ?? '',
            admin: {
                id:           req.user?.sub ?? '',
                email:        req.user?.email ?? 'unknown admin',
                reason:       body.reason,
            },
        });

        await adminSettingsService.logAction({
            action:     'hotel_cancel',
            adminId:    req.user?.sub,
            adminEmail: req.user?.email,
            targetId:   reference,
            details:    { refundInFull: body.refundInFull, reason: body.reason ?? null },
        }).catch(() => undefined);

        res.json(result);
    } catch (err) { next(err); }
});

/**
 * GET /api/v2/admin/bookings/flight/:id/cancel-quote — what the airline will give back.
 *
 * Duffel prices a cancellation before it is made, and the quote carries an id the cancellation
 * then refers to. It is a deliberate separate step for that reason: it is not read-only at the
 * supplier.
 */
router.get('/bookings/flight/:id/cancel-quote', requirePermission('bookings.cancel'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.id ?? '').trim();
        if (!id) throw new AppError(400, 'A booking id is required.', 'VALIDATION_ERROR');
        // Returned as the service gives it: the quote carries its own `success`, and a supplier
        // that declined to price the cancellation is not a failed request.
        res.json(await flights.cancelQuote(id, req.user?.sub ?? '', {
            id: req.user?.sub ?? '', email: req.user?.email ?? 'unknown admin',
        }));
    } catch (err) { next(err); }
});

/**
 * POST /api/v2/admin/bookings/flight/:id/cancel — cancel a flight for a customer.
 *
 * No `refundInFull` here. A flight refund is whatever the airline gives back, applied to what the
 * traveller paid; there is no local policy to override, and returning more than the airline
 * returned is a goodwill payment, not a cancellation. That case goes to Stripe by hand.
 */
router.post('/bookings/flight/:id/cancel', requirePermission('bookings.cancel'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.id ?? '').trim();
        if (!id) throw new AppError(400, 'A booking id is required.', 'VALIDATION_ERROR');
        const body = adminCancelBody.parse(req.body ?? {});

        const result = await flights.cancelBooking(id, req.user?.sub ?? '', body.cancellationId, {
            id:     req.user?.sub ?? '',
            email:  req.user?.email ?? 'unknown admin',
            reason: body.reason,
        });

        await adminSettingsService.logAction({
            action:     'flight_cancel',
            adminId:    req.user?.sub,
            adminEmail: req.user?.email,
            targetId:   id,
            details:    { reason: body.reason ?? null, status: result.status },
        }).catch(() => undefined);

        res.json({ success: true, ...result });
    } catch (err) { next(err); }
});

/**
 * The mobile app's operations screen (C5, ported from v1's /api/admin/mobile).
 *
 *   GET  /admin/mobile              bookings, devices, and whether a key is configured
 *   POST /admin/mobile              { action: 'rotateKey' | 'deleteDevice', id? }
 */
router.get('/mobile', requirePermission('system_settings.manage'), async (req, res, next) => {
    try { res.json({ success: true, ...(await adminMobileService.overview(req.query.page)) }); }
    catch (err) { next(err); }
});

router.post('/mobile', requirePermission('system_settings.manage'), async (req, res, next) => {
    try {
        const body = req.body ?? {};
        if (body.action === 'rotateKey') {
            const result = await adminMobileService.rotateApiKey({ id: req.user?.sub, email: req.user?.email });
            return res.json({ success: true, ...result });
        }
        if (body.action === 'deleteDevice') {
            return res.json({ success: true, ...(await adminMobileService.deleteDevice(body.id)) });
        }
        return res.status(400).json({ success: false, error: `Unknown action: ${body.action}` });
    } catch (err) { next(err); }
});

export default router;

// ─── Payments: the back office's view of money ────────────────────────────────
//
// Derived, not stored: there is no `payments` table, and these read across the tables that each
// own a product. See ADR-0003, and `Payment` in CONTEXT.md for why the grain is the PaymentIntent
// and not the booking.
//
// Staff refund execution lives in the approval workflow above.

/**
 * GET /api/v2/admin/payment-webhooks — Stripe deliveries, newest first.
 *
 * `?stuck=true` narrows to the rows that matter: claimed and never completed, which is a delivery
 * that died part-way through doing real work. There is deliberately **no retry button** — the
 * handlers behind these events are not all idempotent, and replaying one by hand could book or
 * refund twice.
 */
router.get('/payment-webhooks', requirePermission('payments.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const q = webhookListQuery.parse(req.query);
        const limit = Math.min(q.limit ?? 50, 200);

        const where: any = {};
        if (q.stuck) where.completed_at = null;
        if (q.eventType) where.event_type = q.eventType;
        if (q.reference) {
            where.OR = [
                { booking_reference: q.reference },
                { payment_intent_id: q.reference },
                { event_id: q.reference },
            ];
        }

        const [rows, total] = await Promise.all([
            prisma.stripe_processed_events.findMany({
                where, orderBy: { processed_at: 'desc' }, take: limit, skip: ((q.page ?? 1) - 1) * limit,
            }),
            prisma.stripe_processed_events.count({ where }),
        ]);

        res.json({
            success: true,
            total,
            items: rows.map(r => ({
                eventId:         r.event_id,
                eventType:       r.event_type,
                paymentIntentId: r.payment_intent_id,
                bookingReference: r.booking_reference,
                receivedAt:      r.processed_at.toISOString(),
                lastReceivedAt:  r.last_received_at?.toISOString() ?? null,
                completedAt:     r.completed_at?.toISOString() ?? null,
                deliveryCount:   r.delivery_count,
                errorMessage:    r.error_message,
                // The one derived field, and the reason the page exists.
                stuck:           r.completed_at === null,
            })),
        });
    } catch (err) { next(err); }
});

/**
 * POST /api/v2/admin/payments/:paymentIntentId/evidence/export — the pack as a PDF.
 *
 * Rendered server-side and stored in the database (`payment_evidence_exports`), insert-only, so
 * an earlier pack is never overwritten: §8 asks for historical versions, and a pack is evidence
 * of what was known *then*. Handed back as an API path, not a signed link: access is the admin
 * session on the download route below, and every download is audited.
 */
router.post('/payments/:paymentIntentId/evidence/export', requirePermission('payments.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.paymentIntentId ?? '').trim();
        if (!id) throw new AppError(400, 'A payment intent id is required.', 'VALIDATION_ERROR');

        const pack = await paymentEvidenceService.gather(id);
        // `as any` as the invoice route does: @react-pdf types the root element as DocumentProps,
        // which a component returning a Document does not structurally satisfy.
        const pdf = await renderToBuffer(React.createElement(EvidencePdfDocument, { pack }) as any);

        const saved = await saveEvidenceExport({
            paymentIntentId: id,
            generatedAt:     pack.generatedAt,
            pdf,
            exportedBy:      (req as any).user?.id,
            exportedByEmail: (req as any).user?.email,
        });

        await adminSettingsService.logAction({
            action: 'payment_evidence_exported',
            adminId: (req as any).user?.id,
            adminEmail: (req as any).user?.email,
            targetId: id,
        }).catch(() => undefined);

        res.json({
            success: true,
            id: saved.id,
            // Relative to the API base, which the caller already knows and this process does not.
            path: `/admin/payments/${encodeURIComponent(id)}/evidence/exports/${saved.id}`,
            sizeBytes: saved.sizeBytes,
            generatedAt: saved.generatedAt.toISOString(),
        });
    } catch (err) { next(err); }
});

/**
 * GET /api/v2/admin/payments/:paymentIntentId/evidence/exports/:exportId — a stored pack's PDF.
 *
 * Admin session only (the router-wide guard). Looked up by id and payment together, and the
 * download is audited like the view is: who took a customer's evidence out is itself evidence.
 */
router.get('/payments/:paymentIntentId/evidence/exports/:exportId', requirePermission('payments.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.paymentIntentId ?? '').trim();
        const exportId = z.string().uuid().safeParse(req.params.exportId);
        if (!id || !exportId.success) throw new AppError(404, 'Evidence export not found.', 'NOT_FOUND');

        const stored = await findEvidenceExport(id, exportId.data);
        if (!stored) throw new AppError(404, 'Evidence export not found.', 'NOT_FOUND');

        await adminSettingsService.logAction({
            action: 'payment_evidence_downloaded',
            adminId: (req as any).user?.id,
            adminEmail: (req as any).user?.email,
            targetId: id,
        }).catch(() => undefined);

        res.setHeader('Content-Type', stored.contentType);
        res.setHeader('Content-Length', String(stored.pdf.length));
        // Never cached by a shared proxy or kept in a browser's disk cache: it carries a customer's data.
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        // RFC 5987, as the support attachments did: a name can carry characters a bare filename= cannot.
        res.setHeader('Content-Disposition',
            `inline; filename*=UTF-8''${encodeURIComponent(`payment-evidence-${id}.pdf`)}`);
        res.end(stored.pdf);
    } catch (err) { next(err); }
});

// ─── Reconciliation: what Stripe sold that no table records (ADR-0026) ────────
//
// Derived on every read, never stored, so an item leaves the list the moment its booking exists.
// There is deliberately no dismiss: the only way off the list is the rebuild below, or a booking
// written some other way.

const reconciliationQuery = z.object({
    windowDays: z.coerce.number().int().min(1).max(90).optional(),
});

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');
const rebuildBody = z.object({
    propertyName:      z.string().trim().min(1).max(300),
    roomName:          z.string().trim().min(1).max(300),
    checkIn:           isoDate,
    checkOut:          isoDate,
    adults:            z.number().int().min(1).max(30),
    children:          z.number().int().min(0).max(30),
    holderFirstName:   z.string().trim().min(1).max(120),
    holderLastName:    z.string().trim().min(1).max(120),
    holderEmail:       z.string().trim().email().max(254),
    supplierReference: z.string().trim().max(200).optional().default(''),
    status:            z.enum(REBUILD_STATUSES),
    reason:            z.string().trim().min(10, 'Say why, in at least a sentence.').max(1000),
});

/** GET /api/v2/admin/reconciliation — unrecorded hotel, flight and golf payments, and unbranded bookings. */
router.get('/reconciliation', requirePermission('payments.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const q = reconciliationQuery.parse(req.query);
        const brand = readBrand(req.query.brand);
        const [result, missingBrand] = await Promise.all([
            findUnrecordedReservations(q.windowDays ?? 30, brand),
            brand === 'All' ? findBookingsMissingBrand() : { items: [], total: 0 },
        ]);
        // A refusal is reported, not hidden behind an empty list: "cannot tell" is not "nothing wrong".
        res.json({ success: true, ...result, missingBrand });
    } catch (err) { next(err); }
});

/** GET /api/v2/admin/reconciliation/:paymentIntentId/rebuild — the pre-filled form. */
router.get('/reconciliation/:paymentIntentId/rebuild', requirePermission('payments.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.paymentIntentId ?? '').trim();
        if (!id) throw new AppError(400, 'A payment intent id is required.', 'VALIDATION_ERROR');
        res.json({ success: true, draft: await bookingRebuildService.draft(id) });
    } catch (err) { next(err); }
});

/** POST /api/v2/admin/reconciliation/:paymentIntentId/rebuild — write the missing hotel booking. */
router.post('/reconciliation/:paymentIntentId/rebuild', requirePermission('bookings.modify'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.paymentIntentId ?? '').trim();
        if (!id) throw new AppError(400, 'A payment intent id is required.', 'VALIDATION_ERROR');
        const body  = rebuildBody.parse(req.body);
        const actor = { id: (req as any).user?.id, email: (req as any).user?.email };

        const result = await bookingRebuildService.rebuild(id, body, actor);

        await adminSettingsService.logAction({
            action: 'booking_rebuilt', adminId: actor.id, adminEmail: actor.email, targetId: result.bookingId,
            details: { paymentIntentId: id, status: body.status, reason: body.reason },
        }).catch(() => undefined);

        res.status(201).json({ success: true, ...result });
    } catch (err) { next(err); }
});
