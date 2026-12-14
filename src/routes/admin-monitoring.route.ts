import { z } from 'zod';
import { logAdminAction } from '@/lib/admin/audit';
import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { requireAuth, requirePermission } from '@/middleware/auth.middleware';
import type { Permission } from '@/lib/auth/permissions';
import { bounds, filters, MonitoringIdentityMissing, rowLimit, type Filters } from '@/lib/monitoring/source';
import { eventPage, logRows, traceRows } from '@/lib/monitoring/events';
import { incidents, infrastructure, integrations, overview, rules } from '@/lib/monitoring/metrics';
import { boundedRead } from '@/repositories/adminOperations.repository';
import { scheduledJobs } from '@/services/adminOperations.service';
import { databaseReady } from '@/lib/observability/readiness';
import { telemetryForBrand, type LocalTelemetry } from '@/lib/monitoring/local';
import { readBrand, recordBrand, staffBrand } from '@/lib/admin/staffBrand';
import { canonicalBrandName } from '@/lib/brand';

const router = Router();
router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
});
router.use(requireAuth);
function view(path: string, permission: Permission, load: (query: Filters, id: string, store: LocalTelemetry | undefined) => Promise<object> | object) {
    router.get(path, requirePermission(permission), async (req, res) => {
        const parsed = filters.safeParse(req.query);
        if (!parsed.success) return res.status(400).json({ message: 'Invalid monitoring filter.' });
        const brand = parsed.data.brand;
        const store = telemetryForBrand(brand);
        if (brand && brand !== 'All' && (!store || brand !== canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME))) {
            return res.status(503).json({ error: 'BRAND_SOURCE_UNAVAILABLE', message: `Live monitoring for ${brand} is unavailable on this API.` });
        }
        try {
            bounds(parsed.data);
        } catch {
            return res.status(400).json({ message: 'Choose a recent time window.' });
        }
        const id = req.params.id ?? '';
        if (path.includes(':id') && !/^[a-f0-9]{32}$/.test(id))
            return res.status(400).json({ message: 'Invalid trace ID.' });
        try {
            const data = await load(parsed.data, id, store);
            return res.json(store ? { ...data, local: store.describe(parsed.data) } : data);
        } catch (error) {
            if (error instanceof MonitoringIdentityMissing) {
                return res.status(503).json({
                    error: 'MONITORING_IDENTITY_MISSING',
                    message: 'The API has no monitoring client certificate.',
                });
            }
            return res.status(503).json({ message: 'Monitoring data is temporarily unavailable.' });
        }
    });
}
const diagnostic = 'monitoring.diagnostics.view';
view('/overview', 'monitoring.summary.view', async (q, _id, store) => {
    if (store) return store.overview(q, await databaseReady());
    const summary = await overview(q);
    return { ...summary, databaseReadyNow: summary.host.available ? undefined : await databaseReady() };
});
view('/apis', diagnostic, (q, _id, store) => store?.page(q, 'apis') ?? eventPage(q, true));
view('/logs', diagnostic, (q, _id, store) => store?.page(q, 'logs') ?? eventPage(q, false));
view('/traces/:id', diagnostic, (_q, id, store) => store?.trace(id) ?? traceRows(id));
view('/integrations', diagnostic, (q, _id, store) => store?.integrations(q) ?? integrations(q));
view('/infrastructure', diagnostic, (q, _id, store) => store?.infrastructure(q) ?? infrastructure(q));
view('/incidents', 'monitoring.incidents.manage', async (_q, _id, store) => {
    if (!store) return incidents();
    const checks = store.checks(await databaseReady());
    const rows = checks.filter((check) => check.state === 'Active');
    return { rows, total: rows.length, partial: checks.some((check) => check.state === 'Insufficient history') };
});
view('/rules', 'monitoring.rules.manage', async (_q, _id, store) =>
    store ? { rows: store.checks(await databaseReady()) } : rules(),
);
view('/errors', diagnostic, async (q, _id, store) => {
    const { start, end } = bounds(q);
    if (q.service !== 'all' && q.service !== 'cheapestgo-api')
        return { rows: [], hasMore: false, end, pageSize: q.pageSize };
    const rows = await boundedRead(prisma.$queryRaw<
        Array<{ category: string; operation: string; kind: string; count: string; first: Date; last: Date }>
    >`
        SELECT category, operation, error_kind AS kind, occurrences::text AS count, first_seen AS first, last_seen AS last
        FROM monitoring_error_groups WHERE last_seen BETWEEN ${new Date(start)} AND ${new Date(end)}
        ${q.brand && q.brand !== 'All' ? Prisma.sql`AND ${recordBrand(Prisma.sql`source_brand`)}=${q.brand}` : Prisma.empty}
        ORDER BY last_seen ${q.sort === 'oldest' ? Prisma.sql`ASC` : Prisma.sql`DESC`}, fingerprint LIMIT ${q.pageSize + 1} OFFSET ${(q.page - 1) * q.pageSize}`);
    return {
        end,
        pageSize: q.pageSize,
        rows: rows.slice(0, q.pageSize),
        hasMore: rows.length > q.pageSize && q.page * q.pageSize < rowLimit,
        recentErrors: q.page === 1 ? store?.recentErrors({ ...q, end }) : undefined,
    };
});
view('/jobs', diagnostic, async (q, _id, store) => {
    if (store) {
        const { rows: attempts, ...page } = store.page(q, 'jobs');
        return { ...page, attempts, attemptsAvailable: true, jobs: q.brand === 'AirangGo' ? [] : await scheduledJobs() };
    }
    const [jobs, events] = await Promise.all([
        scheduledJobs(),
        logRows(
            { ...q, service: 'cheapestgo-api' },
            ' | job_source="supercronic" or http_route=~"/api/v2/webhooks/.*" or job_outcome=~"failed|succeeded|skipped"',
        ).catch(() => null),
    ]);
    return {
        jobs,
        attemptsAvailable: events !== null,
        pageSize: q.pageSize,
        attempts: events?.rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize) ?? [],
        total: events?.rows.length ?? 0,
        limited: events?.limited ?? false,
        end: events?.end ?? bounds(q).end,
    };
});
// ─── Durable incidents (#215) ────────────────────────────────────────────────
//
// `view('/incidents', …)` above asks Alertmanager what is firing now. These read and write
// the record that outlives it: whether this has happened before, who looked at it, and what
// they did. Acknowledging and resolving go through `logAdminAction`, the one audit writer
// (#118), rather than a second trail beside it.

const uuid = z.string().uuid();
const note = z.object({ note: z.string().trim().max(2000).optional() });

router.get('/incidents/history', requirePermission('monitoring.incidents.manage'), async (req, res) => {
    const open = String(req.query.open ?? '') === 'true';
    const page = z.coerce.number().int().min(1).max(1000000).default(1).safeParse(req.query.page);
    if (!page.success) return res.status(400).json({ message: 'Invalid incident page.' });
    const pageSize = 100;
    const selected = staffBrand.optional().safeParse(req.query.brand);
    if (!selected.success) return res.status(400).json({ message: 'Invalid brand.' });
    const brand = readBrand(selected.data);
    const filter = {
        where: { ...(open ? { status: { not: 'resolved' } } : {}),
            ...(brand === 'All' ? {} : { source_brand: { in: brand === 'AirangGo' ? ['AirangGo','GeomeeGo'] : [brand], mode: 'insensitive' as const } }) },
        orderBy: [{ last_seen: 'desc' as const }, { id: 'asc' as const }],
        skip: (page.data - 1) * pageSize,
        take: pageSize,
    };
    const [total, rows] = await prisma.$transaction(async tx => {
        const total = await tx.monitoring_incidents.count({ where: filter.where });
        const rows = req.query.summary === 'true'
            ? await tx.monitoring_incidents.findMany({ ...filter, select: { id: true, alertname: true, service: true, severity: true, status: true, first_seen: true } })
            : await tx.monitoring_incidents.findMany({ ...filter, include: { monitoring_incident_transitions: { orderBy: { at: 'desc' }, take: 20 } } });
        return [total, rows] as const;
    }, { isolationLevel: 'RepeatableRead' });
    return res.json({ total, rows, page: page.data, pageSize, hasMore: filter.skip + rows.length < total });
});

/** Acknowledged means a person has seen it. It does not clear, and it does not stop alerting. */
router.post('/incidents/:id/acknowledge', requirePermission('monitoring.incidents.manage'), async (req, res) => {
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });
    const parsed = note.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const actor = req.user?.email ?? req.user?.sub ?? 'unknown';
    const updated = await transition(id.data, 'acknowledged', actor, parsed.data.note, {
        acknowledged_by: actor, acknowledged_at: new Date(),
    });
    if (!updated) return res.status(404).json({ error: 'NOT_FOUND' });

    await logAdminAction({
        action: 'monitoring.incident.acknowledged', adminId: req.user?.sub, adminEmail: req.user?.email,
        actorRole: req.user?.role, targetId: id.data, reason: parsed.data.note,
        details: { alertname: updated.alertname, service: updated.service },
    });
    return res.json(updated);
});

/** Resolved by hand. Alertmanager resolves on its own when the condition clears. */
router.post('/incidents/:id/resolve', requirePermission('monitoring.incidents.manage'), async (req, res) => {
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });
    const parsed = note.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const actor = req.user?.email ?? req.user?.sub ?? 'unknown';
    const updated = await transition(id.data, 'resolved', actor, parsed.data.note, {
        resolution_notes: parsed.data.note ?? null, resolved_at: new Date(),
    });
    if (!updated) return res.status(404).json({ error: 'NOT_FOUND' });

    await logAdminAction({
        action: 'monitoring.incident.resolved', adminId: req.user?.sub, adminEmail: req.user?.email,
        actorRole: req.user?.role, targetId: id.data, reason: parsed.data.note,
        details: { alertname: updated.alertname, service: updated.service },
    });
    return res.json(updated);
});

/** The status change and its history row, together or not at all. */
async function transition(id: string, to: string, actor: string, noteText: string | undefined, patch: Prisma.monitoring_incidentsUpdateInput) {
    try {
        return await prisma.$transaction(async (tx) => {
            const current = await tx.monitoring_incidents.findUnique({ where: { id }, select: { status: true } });
            if (!current) return null;
            const updated = await tx.monitoring_incidents.update({
                where: { id }, data: { ...patch, status: to, updated_at: new Date() },
            });
            await tx.monitoring_incident_transitions.create({
                data: { incident_id: id, from_status: current.status, to_status: to, actor, note: noteText ?? null },
            });
            return updated;
        });
    } catch (err: any) {
        console.error(`[incidents] could not move ${id} to ${to}:`, err?.message);
        throw err;
    }
}

export default router;
