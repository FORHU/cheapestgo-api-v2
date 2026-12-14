import { canonicalBrandName } from '@/lib/brand';
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { requestContext, type RequestContext } from './request';

export type ErrorCategory = 'backend' | 'database' | 'supplier' | 'booking' | 'payment';
interface Failure { category: ErrorCategory; operation: string; kind: string; site?: string }
interface Group extends Failure { fingerprint: string; count: number; first: Date; last: Date; context?: RequestContext }
let capture: ((failure: Failure, context?: RequestContext) => void) | undefined;
const databaseCodes = new Set(['23505', '23503', '23502', '40001', '40P01', '57014', '08006', '53300']);

export function captureDatabaseError(message: string) {
    if (!capture) return;
    const kind = /unique constraint/i.test(message) ? 'unique_constraint' :
        /foreign key constraint/i.test(message) ? 'foreign_key_constraint' :
        /timeout|timed out/i.test(message) ? 'timeout' :
        /connect|connection/i.test(message) ? 'connection' : 'query_failed';
    const context = requestContext.getStore();
    capture({ category: 'database', operation: context?.route ?? 'prisma', kind }, context);
}

export function captureException(error: unknown) {
    if (!capture) return;
    const context = requestContext.getStore();
    const code = (error as { code?: unknown } | null)?.code;
    // Prisma emits its query failures at the client even when a repository handles them.
    if (typeof code === 'string' && /^P\d{4}$/.test(code)) return;
    const db = typeof code === 'string' && databaseCodes.has(code);
    const kind = db ? code : error instanceof TypeError ? 'TypeError' : error instanceof SyntaxError ? 'SyntaxError' :
        error instanceof RangeError ? 'RangeError' : 'Error';
    // Hash only the first project source location. Exception messages and caller-provided
    // filenames must never become fields or split one recurring failure per customer.
    const frame = error instanceof Error ? error.stack?.split('\n').slice(1).find(s => /\bat .*[/\\](?:src|dist)[/\\]/.test(s)) : undefined;
    const site = frame?.match(/[/\\]((?:src|dist)[/\\][\w./\\-]+:\d+:\d+)\)?$/)?.[1];
    capture({ category: db ? 'database' : 'backend', operation: context?.route ?? 'background', kind, site }, context);
}
export function captureOperationalFailure(category: ErrorCategory, operation: string, kind: string, context = requestContext.getStore()) {
    capture?.({ category, operation, kind }, context);
}

export function startErrorGroups(sql: postgres.Sql, output: (group: Group, count: string) => void, dropped: (n: number) => void) {
    const brand = canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);
    const pending = new Map<string, Group>();
    let busy = false, cleanupAt = 0;
    capture = ({ category, operation, kind, site }, context) => {
        if (context) { context.errorCategory = category; context.errorKind = kind; context.errorSite = site; }
        const fingerprint = createHash('sha256').update([brand, category, operation, kind, site ?? ''].join('\n')).digest('hex');
        const existing = pending.get(fingerprint), last = new Date();
        if (existing) { existing.count++; existing.last = last; return; }
        if (pending.size >= 256) { dropped(1); return; }
        pending.set(fingerprint, { category, operation, kind, fingerprint, count: 1, first: last, last, context });
    };
    const flush = async () => {
        if (busy || !pending.size) return;
        busy = true;
        const batch = [...pending.values()];
        pending.clear();
        try {
            const rows = batch.map(g => ({ fingerprint: g.fingerprint, source_brand: brand, category: g.category, operation: g.operation,
                error_kind: g.kind, occurrences: g.count, first_seen: g.first, last_seen: g.last }));
            const saved = await sql`INSERT INTO monitoring_error_groups ${sql(rows)} ON CONFLICT (fingerprint) DO UPDATE SET
                occurrences = monitoring_error_groups.occurrences + excluded.occurrences,
                first_seen = least(monitoring_error_groups.first_seen, excluded.first_seen),
                last_seen = greatest(monitoring_error_groups.last_seen, excluded.last_seen) RETURNING fingerprint, occurrences`;
            const totals = new Map(saved.map(row => [row.fingerprint, String(row.occurrences)]));
            for (const group of batch) output(group, totals.get(group.fingerprint)!);
            if (Date.now() >= cleanupAt) {
                cleanupAt = Date.now() + 3600_000;
                await sql`DELETE FROM monitoring_error_groups WHERE fingerprint IN (SELECT fingerprint FROM monitoring_error_groups
                    WHERE last_seen < now() - interval '90 days' ORDER BY last_seen LIMIT 1000)`;
            }
        } catch { dropped(batch.reduce((n, group) => n + group.count, 0)); }
        finally { busy = false; }
    };
    const timer = setInterval(() => { void flush(); }, 1000);
    timer.unref();
    return { flush, close: () => { clearInterval(timer); capture = undefined; } };
}
