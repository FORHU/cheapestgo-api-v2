import { z } from 'zod';
import { codeOf } from '@/lib/observability/suppliers';
import { names } from '@/lib/observability/events';
import { uuid } from '@/lib/observability/request';
import { epoch, iso, readSource, services, surfaces, bounds, rowLimit, type Filters } from './source';

const events: readonly string[] = [...names, 'next.request', 'next.telemetry_dropped'];
const word = (s: string | undefined, re: RegExp) => (s && re.test(s) ? s : null);
const choice = (s: string, allowed: readonly string[]) => (allowed.includes(s) ? s : null);
const numeric = (s: string | undefined) => (s && Number.isFinite(Number(s)) ? Number(s) : null);
const records = z.object({
    status: z.literal('success'),
    data: z.object({
        resultType: z.literal('streams'),
        result: z.array(
            z.object({
                stream: z.record(z.string()),
                values: z.array(
                    z.union([
                        z.tuple([z.string(), z.string()]),
                        z.tuple([z.string(), z.string(), z.record(z.string())]),
                    ]),
                ),
            }),
        ),
    }),
});
export const providers = [
    'travelgatex',
    'etg',
    'duffel',
    'mystifly',
    'stripe',
    // 'resend' stays in this list after #266 removed the transport: it is the whitelist for
    // provider labels on *stored* telemetry, so dropping it would hide the history rather than
    // the provider. Nothing emits it any more — Provider in suppliers.ts no longer has it.
    'resend',
    'smtp',
    'mapbox',
    'rakuten',
    'mystifly_search',
];
export const selector = (q: Filters) =>
    q.service === 'all'
        ? '{service_name=~"cheapestgo-api|cheapestgo-web|airanggo-web|cheapestgo-staff"}'
        : `{service_name=${JSON.stringify(q.service)}}`;
export const requests = ' |~ "^(api[.]request|api[.]health|next[.]request)$"';
export const failedStatus = ' | http_response_status_code=~"[45][0-9]{2}"';
const template = (s: string) => word(s, /^(?:unmatched|\/[\w/.[\]:()-]{0,159})$/);
export function safeKind(value: string | undefined) {
    if (!value) return null;
    if (
        /^(?:http_[1-5]\d{2}|exception|rejection|http|network|next\.error|Error|TypeError|RangeError|SyntaxError|failed|timeout|unique_constraint|foreign_key_constraint|connection|query_failed|23505|23503|23502|40001|40P01|57014|08006|53300)$/i.test(
            value,
        )
    )
        return value;
    return codeOf(value) ?? null;
}
export function project(line: string, ns: string, m: Record<string, string>) {
    const status = numeric(m.http_response_status_code);
    return {
        time: iso(epoch(ns)),
        event: events.includes(line) ? line : 'Operational event',
        service: choice(m.service_name, services),
        surface: choice(m.client_surface, surfaces),
        environment: choice(m.deployment_environment_name, ['production', 'staging', 'development', 'test']),
        severity: choice(m.severity_text, ['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']),
        method: choice(m.http_request_method, ['GET', 'HEAD', 'OPTIONS', 'POST', 'PATCH', 'PUT', 'DELETE', 'OTHER']),
        endpoint: template(m.http_route),
        status,
        duration: numeric(m.duration_ms),
        requestId: word(m.request_id, uuid),
        traceId: word(m.trace_id, /^[a-f0-9]{32}$/),
        category: choice(m.error_category, ['database', 'backend', 'supplier', 'payment', 'booking', 'client']),
        kind: safeKind(m.error_kind),
        site: word(
            m.error_site?.replace(/\\/g, '/'),
            /^(?:src|dist)\/[a-zA-Z0-9_./-]{1,140}\.[jt]sx?:\d{1,6}:\d{1,6}$/,
        ),
        workflow: word(m.workflow_id, uuid),
        provider: choice(m.provider, providers),
        attempt: word(m.attempt_id, uuid),
        business: choice(m.business, [
            'failed',
            'timeout',
            'success',
            'zero',
            'partial',
            'unknown',
            'cache_hit',
            'pending',
        ]),
        code: codeOf(m.provider_code) ?? null,
        delivery: word(m.delivery_key, /^[a-f0-9]{24}$/),
        outcome: choice(m.job_outcome, ['failed', 'succeeded', 'skipped']),
    };
}
export type EventRow = ReturnType<typeof project>;
export { rowLimit };
export function expression(q: Filters, base: string) {
    let expr = selector(q) + base;
    for (const [k, v] of Object.entries({
        http_request_method: q.method,
        http_route: q.endpoint,
        severity_text: q.severity,
        error_category: q.category,
        trace_id: q.trace,
        delivery_key: q.delivery,
    })) {
        if (v) expr += ` | ${k}=${JSON.stringify(v)}`;
    }
    if (q.status === 'failed') expr += failedStatus;
    else if (q.status)
        expr += q.status.endsWith('xx')
            ? ` | http_response_status_code=~"${q.status[0]}[0-9]{2}"`
            : ` | http_response_status_code="${q.status}"`;
    if (q.search) {
        const s = JSON.stringify(q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        // Search only projected columns. Temporary line_format never returns the original log payload.
        expr += ` | label_format event_text="{{ __line__ }}" | line_format "{{.event_text}} {{.http_route}} {{.request_id}} {{.trace_id}} {{.provider}} {{.error_kind}} {{.service_name}}" |~ ${s} | line_format "{{.event_text}}"`;
    }
    return expr;
}
export async function logRows(q: Filters, base = '', limit = rowLimit) {
    const { start, end } = bounds(q);
    const raw = await readSource('loki', '/loki/api/v1/query_range', {
        query: expression(q, base),
        start: String(start * 1e6),
        end: String(end * 1e6),
        limit: String(limit),
        direction: q.sort === 'oldest' ? 'forward' : 'backward',
    });
    const rows = records
        .parse(raw)
        .data.result.flatMap((r) => r.values.map(([ns, line, attrs]) => project(line, ns, { ...r.stream, ...attrs })));
    rows.sort((a, b) =>
        q.sort === 'slowest'
            ? (b.duration ?? -1) - (a.duration ?? -1) || b.time.localeCompare(a.time)
            : q.sort === 'oldest'
              ? a.time.localeCompare(b.time)
              : b.time.localeCompare(a.time),
    );
    return { rows, end, limited: rows.length === limit };
}
export async function eventPage(q: Filters, api: boolean) {
    const result = await logRows(q, api ? requests : '');
    return {
        ...result,
        pageSize: q.pageSize,
        total: result.rows.length,
        rows: result.rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
    };
}

const span = z.object({
    startTimeUnixNano: z.string().regex(/^\d{1,20}$/),
    endTimeUnixNano: z.string().regex(/^\d{1,20}$/),
    attributes: z
        .array(
            z.object({
                key: z.string(),
                value: z.object({
                    stringValue: z.string().optional(),
                    intValue: z.union([z.string(), z.number()]).optional(),
                }),
            }),
        )
        .default([]),
});
const batch = z.object({ scopeSpans: z.array(z.object({ spans: z.array(span) })).default([]) });
export async function traceRows(id: string) {
    const raw = await readSource('tempo', `/api/traces/${id}`);
    if (raw === null) return { retained: false, spans: [] };
    const trace = z.object({ batches: z.array(batch).optional(), resourceSpans: z.array(batch).optional() }).parse(raw);
    return {
        retained: true,
        spans: (trace.batches ?? trace.resourceSpans ?? [])
            .flatMap((b) => b.scopeSpans.flatMap((s) => s.spans))
            .slice(0, 200)
            .map((s) => {
                const fields = Object.fromEntries(
                    s.attributes.map((a) => [
                        a.key.replace(/\./g, '_'),
                        String(a.value.stringValue ?? a.value.intValue ?? ''),
                    ]),
                );
                const row = project('api.request', s.startTimeUnixNano, fields);
                return {
                    time: row.time,
                    method: row.method,
                    endpoint: row.endpoint,
                    status: row.status,
                    duration: Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) / 1e6,
                };
            }),
    };
}
