/**
 * Admin routes — protected by requireAuth + requireRole('admin'), being converted to
 * requirePermission route by route (#106). The role check stays on `router.use` as the safety
 * net until every route below names its own permission; a route with both is not yet done,
 * one with only the permission is converted, and the role check comes off this file only once
 * none are left with just it.
 *
 * GET /api/admin/stats    — aggregate counts and revenue
 * GET /api/admin/bookings — paginated list with optional search
 */

import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth, requireRole, requirePermission } from '@/middleware/auth.middleware';
import { adminContentService } from '@/services/adminContent.service';
import { adminSettingsService } from '@/services/adminSettings.service';
import { adminStripeService } from '@/services/adminStripe.service';
import { adminRevenueService } from '@/services/adminRevenue.service';
import { adminMobileService } from '@/services/adminMobile.service';
import { adminTravelgatexService } from '@/services/adminTravelgatex.service';
import { AppError } from '@/middleware/error.middleware';
import { mergeAdminBookings } from '@/lib/admin/normaliseBooking';
import { prisma } from '@/lib/prisma';
import { validateRoleChange } from '@/lib/auth/roleChange';
import { suspendUser } from '@/lib/auth/suspension';
import { orAccountNotFound, orAccountReferenced } from '@/lib/admin/accountNotFound';
import { roleLabel } from '@/lib/auth/roles';
import { logAdminAction } from '@/lib/admin/audit';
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

const router: Router = Router();

// The same two services the customer's own Cancel button goes through. Held here rather than
// reached for through a controller, because ADR-0004's whole point is that there is no second
// implementation for the team to drift away from.
const hotels = new HotelsService();
const flights = new FlightsService();

// All admin routes below require a valid JWT AND the 'admin' role
router.use(requireAuth, requireRole('admin'));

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

/** Query for the payments table. Dates arrive as strings and are parsed at the route. */

/**
 * What the team sends to cancel on a customer's behalf.
 *
 * `refundInFull` is the override from ADR-0004: it returns the whole charge regardless of the
 * recorded terms. It defaults to false, so the policy binds the team exactly as it binds the
 * customer, and giving back more is something somebody has to ask for.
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
const paymentListQuery = z.object({
    search:        z.string().trim().min(1).max(200).optional(),
    product:       z.enum(['hotel', 'flight', 'unknown']).optional(),
    bookingStatus: z.string().trim().max(60).optional(),
    currency:      z.string().trim().length(3).optional(),
    provider:      z.string().trim().max(40).optional(),
    from:          z.string().datetime().optional(),
    to:            z.string().datetime().optional(),
    limit:         z.coerce.number().int().min(1).max(100).optional(),
    page:          z.coerce.number().int().min(1).optional(),
});

/** The legs of a flight booking, oldest first, as JSON on the booking row. */
const SEGMENTS_SUBQUERY = `(
    SELECT COALESCE(json_agg(json_build_object(
        'airline', s.airline, 'flight_number', s.flight_number,
        'origin', s.origin, 'destination', s.destination, 'departure', s.departure
    ) ORDER BY s.departure), '[]'::json)
    FROM flight_segments s WHERE s.booking_id = f.id
) AS segments`;

/**
 * The flight booking's first-submitted passenger, standing in for a "lead passenger" the
 * schema has no field for. Three existing call sites (flightCancellation.ts, flightConfirmation.ts,
 * invoicePdf.service.ts) already read this as `passengers[0]` off an unordered relation load;
 * `created_at ASC` reproduces that same order reliably, because `insertPassengers` awaits each
 * passenger's `create()` in turn rather than inserting them as a batch, so the earliest
 * `created_at` is the array's first entry. This does not mean "the account holder" — nothing in
 * the schema marks any passenger as primary, so this is the existing convention, not a new rule.
 */
const LEAD_PASSENGER_SUBQUERY = `(
    SELECT CONCAT(p.first_name, ' ', p.last_name)
    FROM passengers p WHERE p.booking_id = f.id
    ORDER BY p.created_at ASC, p.id ASC LIMIT 1
) AS lead_passenger_name`;

const PAGE_SIZE = 20;

// ── GET /api/admin/stats ──────────────────────────────────────────────────────

router.get('/stats', requirePermission('dashboard.view'), async (_req: Request, res: Response, next: NextFunction) => {
    try {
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

// ── GET /api/admin/bookings ───────────────────────────────────────────────────

router.get('/bookings', requirePermission('bookings.view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const page   = Math.max(1, parseInt((req.query.page as string) ?? '1', 10));
        const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        const skip   = (page - 1) * PAGE_SIZE;

        // Both kinds of booking, because admin previously queried `bookings` alone and
        // so could not show a flight at all — no PNR lookup, no ticket state. They live
        // in separate tables with different column names, so each is read on its own
        // terms and normalised below.
        const like = `%${search}%`;

        const [hotelRows, flightRows] = await Promise.all([
            prisma.$queryRawUnsafe<any[]>(
                search
                    ? `SELECT b.id, b.user_id, b.booking_id, b.status, b.total_price::float8 AS total_price, b.currency,
                              b.created_at, b.property_name, b.room_name, b.check_in, b.check_out,
                              b.holder_first_name, b.holder_last_name
                         FROM bookings b
                        WHERE b.id::text ILIKE $1 OR b.user_id::text ILIKE $1
                           OR b.booking_id ILIKE $1 OR b.property_name ILIKE $1
                           OR b.holder_email ILIKE $1
                        ORDER BY b.created_at DESC LIMIT 500`
                    : `SELECT b.id, b.user_id, b.booking_id, b.status, b.total_price::float8 AS total_price, b.currency,
                              b.created_at, b.property_name, b.room_name, b.check_in, b.check_out,
                              b.holder_first_name, b.holder_last_name
                         FROM bookings b
                        ORDER BY b.created_at DESC LIMIT 500`,
                ...(search ? [like] : []),
            ).catch(() => []),

            prisma.$queryRawUnsafe<any[]>(
                search
                    // The segments ride along so the list can name the journey rather than
                    // print a PNR. Aggregated in the same query: 500 bookings would otherwise
                    // be 500 follow-up reads to fill one column.
                    ? `SELECT f.id, f.user_id, f.pnr, f.status, f.total_price::float8 AS total_price, f.charged_price::float8 AS charged_price,
                              f.currency, f.created_at, ${SEGMENTS_SUBQUERY}, ${LEAD_PASSENGER_SUBQUERY}
                         FROM flight_bookings f
                        WHERE f.id::text ILIKE $1 OR f.user_id::text ILIKE $1 OR f.pnr ILIKE $1
                        ORDER BY f.created_at DESC LIMIT 500`
                    : `SELECT f.id, f.user_id, f.pnr, f.status, f.total_price::float8 AS total_price, f.charged_price::float8 AS charged_price,
                              f.currency, f.created_at, ${SEGMENTS_SUBQUERY}, ${LEAD_PASSENGER_SUBQUERY}
                         FROM flight_bookings f
                        ORDER BY f.created_at DESC LIMIT 500`,
                ...(search ? [like] : []),
            ).catch(() => []),
        ]);

        const merged = mergeAdminBookings(hotelRows, flightRows);

        const total      = merged.length;
        const totalPages = Math.ceil(total / PAGE_SIZE);
        const bookings   = merged.slice(skip, skip + PAGE_SIZE);

        return res.json({ bookings, total, page, totalPages });
    } catch (err) {
        next(err);
    }
});

// ── GET /api/admin/users ─────────────────────────────────────────────────────

router.get('/users', requirePermission('users.view'), async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const rows = await prisma.$queryRaw<any[]>`
            SELECT id, email, first_name, last_name, role, banned_at, created_at
            FROM users
            ORDER BY created_at DESC
            LIMIT 500
        `;

        const users = rows.map(u => ({
            id:        u.id,
            fullName:  [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email.split('@')[0],
            email:     u.email,
            role:      u.role ?? 'user',
            isBanned:  !!u.banned_at,
            createdAt: u.created_at,
        }));

        return res.json({ users, total: users.length });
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

router.get('/customers', requirePermission('users.view'), async (_req: Request, res: Response, next: NextFunction) => {
    try {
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
            LEFT JOIN bookings b ON b.user_id = u.id
            GROUP BY u.id, u.email, u.first_name, u.last_name, u.banned_at, u.created_at
            ORDER BY total_spend DESC NULLS LAST, u.created_at DESC
            LIMIT 500
        `;

        const customers = rows.map(r => ({
            id:            r.id,
            name:          [r.first_name, r.last_name].filter(Boolean).join(' ') || r.email.split('@')[0],
            email:         r.email,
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

router.get('/deals', async (req: Request, res: Response, next: NextFunction) => {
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

router.post('/deals', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { action, id, ...body } = req.body as any;
        if (!action) throw new AppError(400, 'action is required', 'VALIDATION_ERROR');

        if (action === 'create_voucher') {
            const row = await prisma.vouchers.create({
                data: {
                    code:               String(body.code).toUpperCase().trim(),
                    description:        body.description ?? '',
                    discount_type:      body.discount_type ?? 'percent',
                    discount_value:     Number(body.discount_value),
                    min_booking_amount: body.min_booking_amount ? Number(body.min_booking_amount) : null,
                    usage_limit:        body.usage_limit ? Number(body.usage_limit) : null,
                    valid_until:        new Date(body.valid_until),
                    active:             true,
                },
            });
            return res.json({ success: true, item: row });
        }

        if (action === 'toggle_voucher') {
            if (!id) throw new AppError(400, 'id is required', 'VALIDATION_ERROR');
            const current = await prisma.vouchers.findUnique({ where: { id }, select: { active: true } });
            if (!current) throw new AppError(404, 'Voucher not found', 'NOT_FOUND');
            await prisma.vouchers.update({ where: { id }, data: { active: !current.active } });
            return res.json({ success: true, active: !current.active });
        }

        if (action === 'delete_voucher') {
            if (!id) throw new AppError(400, 'id is required', 'VALIDATION_ERROR');
            await prisma.vouchers.delete({ where: { id } });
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

router.post('/communication/send', async (req: Request, res: Response, next: NextFunction) => {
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
            recipients = [user[0].email];
        } else {
            // Fetch all non-banned user emails
            const rows = await prisma.$queryRaw<{ email: string }[]>`
                SELECT email FROM users WHERE banned_at IS NULL ORDER BY created_at DESC LIMIT 2000
            `;
            recipients = rows.map(r => r.email).filter(Boolean);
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

router.get('/destinations', async (req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminContentService.listDestinations(req.query)) }); }
    catch (err) { next(err); }
});

router.post('/destinations', async (req: Request, res: Response, next: NextFunction) => {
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

router.get('/saved-trips', async (req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminContentService.listSavedTrips(req.query)) }); }
    catch (err) { next(err); }
});

router.post('/saved-trips', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const body = req.body ?? {};
        if (body.action !== 'delete') {
            return res.status(400).json({ success: false, error: `Unknown action: ${body.action}` });
        }
        res.json({ success: true, ...(await adminContentService.deleteSavedTrips(body)) });
    } catch (err) { next(err); }
});

router.get('/price-alerts', async (req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminContentService.listPriceAlerts(req.query)) }); }
    catch (err) { next(err); }
});

router.post('/price-alerts', async (req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminContentService.actOnPriceAlerts(req.body ?? {})) }); }
    catch (err) { next(err); }
});

router.get('/notifications', async (_req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminContentService.listNotifications()); }
    catch (err) { next(err); }
});

router.post('/notifications', async (req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminContentService.actOnNotifications(req.body ?? {})); }
    catch (err) { next(err); }
});

// ─── C5: settings, search, brand view and supplier health ────────────────────

router.get('/settings', async (_req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, settings: await adminSettingsService.getSettings() }); }
    catch (err) { next(err); }
});

router.post('/settings', async (req: Request, res: Response, next: NextFunction) => {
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

router.get('/search', async (req: Request, res: Response, next: NextFunction) => {
    try { res.json(await adminSettingsService.search(String(req.query.q ?? ''))); }
    catch (err) { next(err); }
});

router.get('/tgx-health', async (_req: Request, res: Response, next: NextFunction) => {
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
router.get('/travelgatex', async (_req: Request, res: Response, next: NextFunction) => {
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
router.get('/supplier-health', async (_req: Request, res: Response, next: NextFunction) => {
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

router.post('/brand', async (req: Request, res: Response, next: NextFunction) => {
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
const RUNNABLE_CRONS = new Set([
    'cache-cleanup',
    'check-price-alerts',
    'cleanup-sessions',
    'cleanup-orphaned-duffel-orders',
    'etg-reviews-sync',
    'fill-dest-cache',
    'geocode-hotels',
    // Moves only bookings already past their deadline, so running it early changes nothing.
    'golf-booking-sweep',
    // Adds missing tee times only; never changes or removes one, so a second run is a no-op.
    'golf-generate-tee-times',
    // Both read-only reporters — they notify and stop, never repair, so running one by hand
    // is safe and is often exactly what is wanted after a suspected discrepancy.
    'hotel-reconciliation',
    'otv-credit-check',
    'platform-cost-reconciliation',
    'poll-pending-tickets',
    'refresh-hotel-content',
    'refresh-popular-flights',
    'seed-room-groups',
    'sync-dest-cache',
    'sync-flight-deals',
]);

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
 * POST /api/v2/admin/stripe          { bookingId, reason? } — refund that booking in full
 *
 * Ported from v1 (C5). The refund is the one action in the back office that moves money out, so
 * it is logged with the admin who asked for it, and an already-refunded charge is reported
 * rather than refunded again.
 */
router.get('/stripe', requirePermission('payments.view'), async (_req: Request, res: Response, next: NextFunction) => {
    try { res.json({ success: true, ...(await adminStripeService.overview()) }); }
    catch (err) { next(err); }
});

router.post('/stripe', requirePermission('payments.refund.approve'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const bookingId = String(req.body?.bookingId ?? '');
        const reason = req.body?.reason === 'duplicate' || req.body?.reason === 'fraudulent'
            ? req.body.reason
            : 'requested_by_customer';

        const result = await adminStripeService.refundBooking(bookingId, reason, { id: req.user?.sub, email: req.user?.email });
        await adminSettingsService.logAction({
            action: result.alreadyRefunded ? 'refund_skipped_already_refunded' : 'refund_booking',
            adminId: req.user?.sub,
            adminEmail: req.user?.email,
            targetId: bookingId,
            details: result as Record<string, unknown>,
        });

        res.json({ success: true, ...result });
    } catch (err) { next(err); }
});

// ─── Cancellations: the team on the customer's own path ───────────────────────
//
// ADR-0004. These call the same service method the traveller's own Cancel button calls, with an
// `admin` on it. The policy engine, the supplier call, the refund and the lifecycle are therefore
// the same code for both, and the only recorded differences are who asked and whether they
// deliberately returned more than the recorded terms allow.
//
// Not to be confused with `POST /stripe` above, which moves money and nothing else, has no button,
// and exists for the case where the booking record itself is too broken for this path to run.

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

        const result = await hotels.cancelBooking({
            bookingRef: reference,
            // Ignored while `admin` is set: the service takes the refund's owner from the booking.
            userId:     req.user?.sub ?? '',
            admin: {
                id:           req.user?.sub ?? '',
                email:        req.user?.email ?? 'unknown admin',
                refundInFull: body.refundInFull,
                reason:       body.reason,
            },
        });

        await adminSettingsService.logAction({
            action:     body.refundInFull ? 'hotel_cancel_refund_override' : 'hotel_cancel',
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
router.get('/mobile', async (req, res, next) => {
    try { res.json({ success: true, ...(await adminMobileService.overview(req.query.page)) }); }
    catch (err) { next(err); }
});

router.post('/mobile', async (req, res, next) => {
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
// Read-only on purpose. Refunding stays where it already is, at POST /stripe above, so there is
// exactly one route in this service that moves money.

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
            adminId: (req as any).user?.id,
            adminEmail: (req as any).user?.email,
            targetId: id,
        }).catch(() => undefined);

        res.json({ success: true, ...pack });
    } catch (err) { next(err); }
});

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
router.get('/reconciliation', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const q = reconciliationQuery.parse(req.query);
        const [result, missingBrand] = await Promise.all([
            findUnrecordedReservations(q.windowDays ?? 30),
            findBookingsMissingBrand(),
        ]);
        // A refusal is reported, not hidden behind an empty list: "cannot tell" is not "nothing wrong".
        res.json({ success: true, ...result, missingBrand });
    } catch (err) { next(err); }
});

/** GET /api/v2/admin/reconciliation/:paymentIntentId/rebuild — the pre-filled form. */
router.get('/reconciliation/:paymentIntentId/rebuild', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.paymentIntentId ?? '').trim();
        if (!id) throw new AppError(400, 'A payment intent id is required.', 'VALIDATION_ERROR');
        res.json({ success: true, draft: await bookingRebuildService.draft(id) });
    } catch (err) { next(err); }
});

/** POST /api/v2/admin/reconciliation/:paymentIntentId/rebuild — write the missing hotel booking. */
router.post('/reconciliation/:paymentIntentId/rebuild', async (req: Request, res: Response, next: NextFunction) => {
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
