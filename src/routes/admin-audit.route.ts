import { Router, Request, Response, NextFunction } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { requireAuth, requirePermission } from '@/middleware/auth.middleware';
import { prisma } from '@/lib/prisma';
import { staffBrand } from '@/lib/admin/staffBrand';

/**
 * The reading end of #118. Filtered, paginated, and nothing here ever writes — the "nothing
 * in the application can modify or delete a record" requirement is partly this file simply
 * having no PUT/PATCH/DELETE, and partly the table itself (see the migration).
 */
const router: Router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.use(requireAuth, requirePermission('audit_logs.view'));

const PAGE_SIZE_DEFAULT = 50;
const PAGE_SIZE_MAX = 200;

const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

const dateBound = z.union([z.string().date(), z.string().datetime()]);
const filters = z.object({
    brand:    staffBrand.optional(),
    staff:    z.string().trim().min(1).max(200).optional(),
    action:   z.string().trim().min(1).max(80).optional(),
    resource: z.string().trim().min(1).max(120).optional(),
    from:     dateBound.optional(),
    to:       dateBound.optional(),
});
const listQuery = filters.extend({
    page:     z.coerce.number().int().min(1).optional(),
    limit:    z.coerce.number().int().min(1).max(PAGE_SIZE_MAX).optional(),
});
const exportQuery = filters.required({ from: true, to: true });
const newestFirst: Prisma.admin_audit_logOrderByWithRelationInput[] = [{ created_at: 'desc' }, { id: 'desc' }];

function auditWhere(q: z.infer<typeof filters>): Prisma.admin_audit_logWhereInput {
    const where: Prisma.admin_audit_logWhereInput = {};
    if (q.brand && q.brand !== 'All') where.subject_brand = { is: { brand: q.brand } };
    if (q.staff) {
        where.OR = [
            { admin_email: { contains: q.staff, mode: 'insensitive' } },
            ...(isUuid(q.staff) ? [{ admin_id: q.staff }] : []),
        ];
    }
    if (q.action) where.action = q.action;
    if (q.resource) {
        const matches: Prisma.admin_audit_logWhereInput[] = [
            { target_id: q.resource },
            { details: { path: ['bookingId'], equals: q.resource } },
            { details: { path: ['paymentIntent'], equals: q.resource } },
        ];
        // The refusal writer records the request path, while successful operations use the ID.
        if (isUuid(q.resource)) matches.push({
            action: 'permission_refused',
            OR: [{ target_id: { contains: `/${q.resource}/` } }, { target_id: { endsWith: `/${q.resource}` } },
                { target_id: { contains: `/${q.resource}?` } }],
        });
        where.AND = [{ OR: matches }];
    }
    if (q.from || q.to) {
        const start = q.from ? new Date(q.from) : undefined;
        const end = q.to ? new Date(q.to) : undefined;
        const wholeDay = q.to?.length === 10;
        if (end && wholeDay) end.setUTCDate(end.getUTCDate() + 1);
        if (start && end && (wholeDay ? start >= end : start > end)) {
            throw new z.ZodError([{ code: 'custom', path: ['to'], message: 'End date must be on or after start date.' }]);
        }
        where.created_at = { ...(start && { gte: start }), ...(end && (wholeDay ? { lt: end } : { lte: end })) };
    }
    return where;
}

/** api-v2's own naming (snake_case columns) stays off the wire; the console reads camelCase. */
const toView = (row: {
    id: string; action: string; admin_id: string | null; admin_email: string | null;
    actor_role: string | null; target_id: string | null; reason: string | null;
    ip: string | null; user_agent: string | null; correlation_id: string | null;
    previous_value: unknown; new_value: unknown; details: unknown; created_at: Date;
}) => ({
    id:            row.id,
    action:        row.action,
    adminId:       row.admin_id,
    adminEmail:    row.admin_email,
    actorRole:     row.actor_role,
    targetId:      row.target_id,
    reason:        row.reason,
    ip:            row.ip,
    userAgent:     row.user_agent,
    correlationId: row.correlation_id,
    previousValue: row.previous_value,
    newValue:      row.new_value,
    details:       row.details,
    createdAt:     row.created_at.toISOString(),
});

/** GET /api/v2/admin/audit-logs — filtered by staff, action, resource and date (#118's own "done when"). */
router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const q = listQuery.parse(req.query);
        const limit = q.limit ?? PAGE_SIZE_DEFAULT;
        const page  = q.page  ?? 1;

        const where = auditWhere(q);

        const [rows, total] = await Promise.all([
            prisma.admin_audit_log.findMany({
                where, orderBy: newestFirst,
                take: limit, skip: (page - 1) * limit,
            }),
            prisma.admin_audit_log.count({ where }),
        ]);

        res.json({ success: true, total, page, items: rows.map(toView) });
    } catch (err) { next(err); }
});

router.get('/export', async (req, res, next) => {
    try {
        const q = exportQuery.parse(req.query);
        const where: Prisma.admin_audit_logWhereInput = { AND: [auditWhere(q), { created_at: { lte: new Date() } }] };
        const findBatch = (after?: string) => prisma.admin_audit_log.findMany({
            where, orderBy: newestFirst, take: PAGE_SIZE_MAX,
            ...(after && { cursor: { id: after }, skip: 1 }),
        });
        // Fetch before sending headers so a database failure still returns a normal HTTP error.
        const first = await findBatch();
        const jsonRows = async function* () {
            yield '[\n';
            let rows = first;
            let separator = '';
            while (rows.length) {
                for (const row of rows) {
                    yield separator + JSON.stringify(toView(row));
                    separator = ',\n';
                }
                if (rows.length < PAGE_SIZE_MAX) break;
                rows = await findBatch(rows[rows.length - 1].id);
            }
            yield '\n]\n';
        };
        res.attachment(`audit-log-${q.from.slice(0, 10)}-to-${q.to.slice(0, 10)}.json`);
        await pipeline(Readable.from(jsonRows()), res);
    } catch (err) { if (!res.destroyed) next(err); }
});

export default router;
