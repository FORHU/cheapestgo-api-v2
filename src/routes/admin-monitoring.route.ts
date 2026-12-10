import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { requireAuth, requirePermission } from '@/middleware/auth.middleware';
import type { Permission } from '@/lib/auth/permissions';
import { bounds, filters, type Filters } from '@/lib/monitoring/source';
import { eventPage, logRows, traceRows } from '@/lib/monitoring/events';
import { incidents, infrastructure, integrations, overview, rules } from '@/lib/monitoring/metrics';
import { schedule, lastScheduled } from '@/lib/monitoring/schedule';

const router = Router();
router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
});
router.use(requireAuth);
function view(path: string, permission: Permission, load: (query: Filters, id: string) => Promise<unknown>) {
    router.get(path, requirePermission(permission), async (req, res) => {
        const parsed = filters.safeParse(req.query);
        if (!parsed.success) return res.status(400).json({ message: 'Invalid monitoring filter.' });
        try {
            bounds(parsed.data);
        } catch {
            return res.status(400).json({ message: 'Choose a recent time window.' });
        }
        const id = req.params.id ?? '';
        if (path.includes(':id') && !/^[a-f0-9]{32}$/.test(id))
            return res.status(400).json({ message: 'Invalid trace ID.' });
        try {
            return res.json(await load(parsed.data, id));
        } catch {
            return res.status(503).json({ message: 'Monitoring data is temporarily unavailable.' });
        }
    });
}
async function readDatabase<T>(query: Prisma.PrismaPromise<T>) {
    const [, rows] = await prisma.$transaction([prisma.$executeRaw`SET LOCAL statement_timeout = '2500ms'`, query]);
    return rows;
}
const diagnostic = 'monitoring.diagnostics.view';
view('/overview', 'monitoring.summary.view', overview);
view('/apis', diagnostic, (q) => eventPage(q, true));
view('/logs', diagnostic, (q) => eventPage(q, false));
view('/traces/:id', diagnostic, (_q, id) => traceRows(id));
view('/integrations', diagnostic, integrations);
view('/infrastructure', diagnostic, infrastructure);
view('/incidents', 'monitoring.incidents.manage', incidents);
view('/rules', 'monitoring.rules.manage', rules);
view('/errors', diagnostic, async (q) => {
    const { start, end } = bounds(q);
    if (q.service !== 'all' && q.service !== 'cheapestgo-api') return { rows: [], hasMore: false, end };
    const rows = await readDatabase(prisma.$queryRaw<
        Array<{ category: string; operation: string; kind: string; count: string; first: Date; last: Date }>
    >`
        SELECT category, operation, error_kind AS kind, occurrences::text AS count, first_seen AS first, last_seen AS last
        FROM monitoring_error_groups WHERE last_seen BETWEEN ${new Date(start)} AND ${new Date(end)}
        ORDER BY last_seen ${q.sort === 'oldest' ? Prisma.sql`ASC` : Prisma.sql`DESC`}, fingerprint LIMIT 26 OFFSET ${(q.page - 1) * 25}`);
    return { end, rows: rows.slice(0, 25), hasMore: rows.length > 25 && q.page < 40 };
});
view('/jobs', diagnostic, async (q) => {
    const inventory = schedule();
    const [history, events] = await Promise.all([
        readDatabase(
            prisma.$queryRaw<
                Array<{
                    endpoint: string;
                    last_run: Date;
                    last_success: Date | null;
                    status: number;
                    duration_ms: number;
                }>
            >`SELECT endpoint,last_run,last_success,status,duration_ms FROM monitoring_scheduled_jobs ORDER BY endpoint LIMIT 100`,
        ),
        logRows(
            { ...q, service: 'cheapestgo-api' },
            ' | job_source="supercronic" or http_route=~"/api/v2/webhooks/.*" or job_outcome=~"failed|succeeded|skipped"',
        ),
    ]);
    return {
        jobs: inventory.map((job) => ({
            ...job,
            expected: lastScheduled(job.schedule, Date.now() - 120000),
            last: history.find((r) => r.endpoint === job.endpoint) ?? null,
        })),
        attempts: events.rows.slice((q.page - 1) * 25, q.page * 25),
        total: events.rows.length,
        limited: events.limited,
        end: events.end,
    };
});
export default router;
