import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalBrandName } from '@/lib/brand';
import { completedRequests, requestContext, type RequestContext } from '@/lib/observability/request';
import { operationalEvents, type SafeEvent } from '@/lib/observability/events';
import { supplierEvents, type SupplierEvent } from '@/lib/observability/suppliers';
import { retryEvents } from './schedule';
import { project, rowLimit, type EventRow } from './events';
import { bounds, iso, type Filters } from './source';

const day = 86_400_000;
const environment = process.env.DEPLOY_ENV ?? process.env.NODE_ENV ?? '';
const brand = canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);

type Observation = {
    at: number;
    row: EventRow;
    started?: string;
    scheduled?: boolean;
};
type Sample = { at: number; rss: number; cpu: number | null };
type JobRun = {
    endpoint: string;
    last_run: Date;
    last_success: Date | null;
    status: number;
    duration_ms: number;
};

// A full buffer overwrites its oldest entry in constant time on the request path.
class History<T extends { at: number }> {
    private entries: (T | undefined)[] = [];
    private next = 0;
    private count = 0;
    overwrittenThrough = 0;
    constructor(private capacity: number) {}
    add(entry: T) {
        const replaced = this.entries[this.next];
        if (replaced) this.overwrittenThrough = Math.max(this.overwrittenThrough, replaced.at);
        this.entries[this.next] = entry;
        this.next = (this.next + 1) % this.capacity;
        this.count = Math.min(this.count + 1, this.capacity);
    }
    between(start: number, end: number) {
        const from = Math.max(start, Date.now() - day);
        const result: T[] = [];
        for (let i = 1; i <= this.count; i++) {
            const entry = this.entries[(this.next - i + this.capacity) % this.capacity];
            if (entry && entry.at >= from && entry.at <= end) result.push(entry);
        }
        return result;
    }
    expire(before: number) {
        while (this.count) {
            const index = (this.next - this.count + this.capacity) % this.capacity;
            if (this.entries[index]!.at >= before) break;
            this.entries[index] = undefined;
            this.count--;
        }
    }
}

const failed = (status: number | null) => status !== null && status >= 400 && status < 600;
const failedSupplier = (r: Pick<EventRow, 'business'> | SupplierEvent) =>
    r.business === 'failed' || r.business === 'timeout';
const isRequest = (r: EventRow) => r.event === 'api.request' || r.event === 'api.health';

function latency(values: number[]) {
    values.sort((a, b) => a - b);
    const quantile = (fraction: number) => {
        if (!values.length) return null;
        const index = fraction * (values.length - 1),
            lower = Math.floor(index);
        return values[lower] + (index - lower) * (values[Math.ceil(index)] - values[lower]);
    };
    return {
        average: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
        p95: quantile(0.95),
        p99: quantile(0.99),
    };
}

function matches(row: EventRow, q: Filters) {
    if (
        (q.method && row.method !== q.method) ||
        (q.endpoint && row.endpoint !== q.endpoint) ||
        (q.severity && row.severity !== q.severity) ||
        (q.category && row.category !== q.category) ||
        (q.trace && row.traceId !== q.trace) ||
        (q.delivery && row.delivery !== q.delivery)
    )
        return false;
    if (q.status) {
        const status = String(row.status);
        if (
            q.status === 'failed'
                ? !failed(row.status)
                : q.status.endsWith('xx')
                  ? !status.startsWith(q.status[0])
                  : status !== q.status
        )
            return false;
    }
    return (
        !q.search ||
        [row.event, row.endpoint, row.requestId, row.traceId, row.provider, row.kind, row.service, row.surface].some((field) =>
            field?.includes(q.search!),
        )
    );
}

export class LocalTelemetry {
    private readonly jobs = new Map<string, JobRun>();
    private readonly events = new History<Observation>(rowLimit);
    private readonly samples = new History<Sample>(1441);
    private readonly started = Date.now();
    private cpu = process.cpuUsage();
    private clock = performance.now();

    private coverageStart() {
        return Math.max(this.started, this.events.overwrittenThrough + 1, Date.now() - day);
    }

    describe(q: Filters) {
        const { start } = bounds(q);
        return {
            brand,
            started: iso(this.started),
            since: iso(this.coverageStart()),
            capacity: rowLimit,
            partial: start < this.coverageStart(),
            serviceObserved: q.service === 'all' || q.service === 'cheapestgo-api',
        };
    }

    record(
        name: string,
        severity: string,
        context: RequestContext | undefined,
        fields: Record<string, string> = {},
        request = false,
    ) {
        const at = Date.now();
        // project() is also used for Loki responses. Only its allowlisted, validated fields survive.
        const row = project(name, String(at) + '000000', {
            service_name: 'cheapestgo-api',
            deployment_environment_name: environment,
            severity_text: severity,
            http_route: context?.route ?? '',
            http_request_method: context?.method ?? '',
            request_id: context?.requestId ?? '',
            trace_id: context?.traceId ?? '',
            workflow_id: context?.workflowId ?? '',
            error_category:
                context?.errorCategory ?? (request && Number(fields.http_response_status_code) >= 500 ? 'backend' : ''),
            error_kind:
                context?.errorKind ??
                (request && Number(fields.http_response_status_code) >= 400
                    ? 'http_' + fields.http_response_status_code
                    : ''),
            error_site: context?.errorSite ?? '',
            delivery_key: context?.deliveryKey ?? '',
            ...fields,
        });
        this.events.add({
            at,
            row,
            scheduled: request && context?.scheduled,
            started:
                request && context && /^\d{1,20}$/.test(context.start) ? iso(Number(context.start) / 1e6) : undefined,
        });
        if (
            request &&
            context?.scheduled &&
            row.endpoint &&
            /^\/api\/v2\/(cron|internal)\//.test(row.endpoint) &&
            row.status !== null
        ) {
            const previous = this.jobs.get(row.endpoint);
            if (previous || this.jobs.size < 100) {
                const last_run = new Date(at);
                this.jobs.set(row.endpoint, {
                    endpoint: row.endpoint,
                    last_run,
                    status: row.status,
                    duration_ms: row.duration ?? 0,
                    last_success: row.status >= 200 && row.status < 400 ? last_run : (previous?.last_success ?? null),
                });
            }
        }
    }

    lastJob(endpoint: string, saved?: JobRun) {
        const live = this.jobs.get(endpoint);
        if (!live) return saved ?? null;
        if (!saved) return live;
        return {
            ...(live.last_run > saved.last_run ? live : saved),
            last_success:
                live.last_success && (!saved.last_success || live.last_success > saved.last_success)
                    ? live.last_success
                    : saved.last_success,
        };
    }

    recentErrors(q: Filters) {
        const groups = new Map<string, { operation: string; kind: string; count: number; last: string }>();
        for (const { row } of this.window(q)) {
            if (!isRequest(row) || !row.status || row.status < 500 || !row.endpoint) continue;
            const kind = row.kind ?? 'http_' + row.status;
            const key = row.endpoint + ' ' + kind,
                existing = groups.get(key);
            if (existing) existing.count++;
            else
                groups.set(key, {
                    operation: row.endpoint,
                    kind,
                    count: 1,
                    last: row.time,
                });
        }
        return Array.from(groups.values()).slice(0, 25);
    }

    sample(initial = false) {
        this.events.expire(Date.now() - day);
        const now = performance.now(),
            current = process.cpuUsage();
        const micros = current.user + current.system - this.cpu.user - this.cpu.system;
        this.samples.add({
            at: Date.now(),
            rss: process.memoryUsage.rss() / 1048576,
            cpu: initial || now <= this.clock ? null : micros / (10 * (now - this.clock)),
        });
        this.cpu = current;
        this.clock = now;
    }

    private window(q: Filters) {
        if (q.service !== 'all' && q.service !== 'cheapestgo-api') return [];
        const { start, end } = bounds(q);
        return this.events.between(start, end).sort((a, b) => b.at - a.at);
    }

    supplierCalls(provider?: string) {
        return this.events.between(Date.now() - day, Date.now())
            .filter(({ row }) => row.event === 'supplier.attempt' && row.provider && (!provider || row.provider === provider))
            .slice(0, 50).map(({ row }) => ({ provider: row.provider, created_at: row.time,
                response_status: row.status, duration_ms: row.duration, operation: row.endpoint }));
    }

    page(q: Filters, view: 'apis' | 'logs' | 'jobs') {
        const { end } = bounds(q);
        const events = this.window({ ...q, end }).filter(
            ({ row, scheduled }) =>
                matches(row, q) &&
                (view === 'logs' ||
                    (view === 'apis'
                        ? isRequest(row)
                        : scheduled || row.event === 'queue.retry' || row.endpoint?.startsWith('/api/v2/webhooks/'))),
        );
        if (q.sort === 'oldest') events.reverse();
        if (q.sort === 'slowest') events.sort((a, b) => (b.row.duration ?? -1) - (a.row.duration ?? -1));
        return {
            end,
            total: events.length,
            pageSize: q.pageSize,
            limited: false,
            rows: events.slice((q.page - 1) * q.pageSize, q.page * q.pageSize).map((e) => e.row),
        };
    }

    trace(id: string) {
        const events = this.events
            .between(Date.now() - day, Date.now())
            .filter((e) => e.started && e.row.traceId === id);
        return {
            retained: events.length > 0,
            spans: events.reverse().map((event) => ({
                time: event.started,
                method: event.row.method,
                endpoint: event.row.endpoint,
                status: event.row.status,
                duration: event.row.duration,
            })),
        };
    }

    integrations(q: Filters) {
        const groups = new Map<string, EventRow[]>();
        for (const { row } of this.window(q)) {
            if (!row.provider) continue;
            const group = groups.get(row.provider);
            if (group) group.push(row);
            else groups.set(row.provider, [row]);
        }
        const rows = Array.from(groups, ([provider, events]) => {
            const attempts = events.filter((e) => e.event === 'supplier.attempt');
            const resultById = new Map(events.filter((e) => e.event === 'supplier.result').map((e) => [e.attempt, e]));
            const outcomes = attempts.map((e) => (failedSupplier(e) ? e : (resultById.get(e.attempt) ?? e)));
            const failures = outcomes.filter(failedSupplier);
            const success = events.find((e) => e.business === 'success')?.time ?? null;
            const failure = events.find(failedSupplier)?.time ?? null;
            const last = [success, failure]
                .filter((s): s is string => !!s)
                .sort()
                .pop();
            const state = !last
                ? 'No observations'
                : (q.end ?? Date.now()) - Date.parse(last) > 900000
                  ? 'Stale'
                  : last === failure
                    ? 'Failing'
                    : 'Available';
            return {
                provider,
                state,
                total: attempts.length,
                successes: outcomes.filter((e) => e.business === 'success').length,
                failures: failures.length,
                timeouts: failures.filter((e) => e.business === 'timeout').length,
                failureRate: attempts.length ? (100 * failures.length) / attempts.length : null,
                ...latency(attempts.flatMap((e) => (e.duration === null ? [] : [e.duration]))),
                success,
                failure,
                codes: [...new Set(failures.flatMap((e) => (e.code ? [e.code] : [])))],
                recentFailures: failures.slice(0, 5).map((e) => ({ time: e.time, code: e.code, status: e.status })),
                incidents: [],
            };
        });
        return { rows, statusAvailable: true, alertsAvailable: false };
    }

    checks(ready: boolean) {
        const end = Date.now(),
            start = end - 300_000;
        const errors = this.events.between(start, end).filter(({ row }) => isRequest(row) && (row.status ?? 0) >= 500);
        return [
            {
                name: 'Database readiness',
                state: ready ? 'Clear' : 'Active',
                severity: 'Critical',
                time: iso(end),
            },
            {
                name: 'At least 5 API server errors in 5 minutes',
                state: errors.length >= 5 ? 'Active' : this.coverageStart() > start ? 'Insufficient history' : 'Clear',
                severity: 'Warning',
                time: errors[0]?.row.time ?? null,
            },
        ];
    }

    overview(q: Filters, ready: boolean) {
        const { start, end } = bounds(q);
        const snapshot = { ...q, end };
        const observations = this.window(snapshot).filter((e) => isRequest(e.row));
        const requests = observations.map((e) => e.row);
        const width = (end - start) / 12;
        const since = this.coverageStart();
        const timeline = Array.from({ length: 12 }, (_, i) => {
            const from = start + i * width,
                to = from + width;
            return {
                from,
                to,
                coverage: since > to || (since === to && i < 11) ? 'none' : since > from ? 'partial' : 'full',
                succeeded: 0,
                failed: 0,
            };
        });
        for (const event of observations) {
            const bucket = timeline[Math.min(11, Math.floor((event.at - start) / width))];
            if (bucket.coverage === 'none') bucket.coverage = 'partial';
            if (failed(event.row.status)) bucket.failed++;
            else bucket.succeeded++;
        }
        const failures = requests.filter((e) => failed(e.status)).length;
        const probe = requests.find((e) => e.endpoint === '/api/v2/health' || e.endpoint === '/api/v2/health/ready');
        return {
            end,
            databaseReadyNow: ready,
            traffic: {
                available: true,
                data: {
                    total: requests.length,
                    succeeded: requests.length - failures,
                    timeline: q.service === 'all' || q.service === 'cheapestgo-api' ? timeline : undefined,
                    failed: failures,
                    errorRate: requests.length ? (100 * failures) / requests.length : null,
                    observed: requests[0]?.time ?? null,
                    availability: probe ? { status: probe.status, observed: probe.time } : null,
                    ...latency(requests.flatMap((e) => (e.duration === null ? [] : [e.duration]))),
                },
            },
            suppliers: {
                available: true,
                data: this.integrations(snapshot).rows.map(({ provider, state }) => ({
                    provider,
                    state,
                })),
            },
            host: { available: false, data: null },
            alerts: {
                available: true,
                data: this.checks(ready).filter((rule) => rule.state === 'Active').length,
            },
            process: {
                uptimeSeconds: Math.floor(process.uptime()),
                rssMiB: process.memoryUsage.rss() / 1048576,
            },
        };
    }

    infrastructure(q: Filters) {
        const { start, end } = bounds(q);
        const samples = this.samples.between(start, end).sort((a, b) => a.at - b.at);
        return {
            end,
            step: 60,
            series: [
                {
                    name: 'API process memory (MiB)',
                    target: brand,
                    points: samples.map((s) => [s.at / 1000, s.rss]),
                },
                {
                    name: 'API CPU (% of one core)',
                    target: brand,
                    points: samples.flatMap((s) => (s.cpu === null ? [] : [[s.at / 1000, s.cpu]])),
                },
            ].filter((s) => s.points.length),
        };
    }
}

export let localTelemetry: LocalTelemetry | undefined;
let instanceTelemetry: LocalTelemetry | undefined;

// The central reader can combine storefronts. A brand-specific request must read this API's own observations.
export function telemetryForBrand(brand: Filters['brand']) {
    return brand && brand !== 'All' ? instanceTelemetry : localTelemetry;
}

export function configureLocalTelemetry() {
    const dir = process.env.TELEMETRY_CERT_DIR ?? '/run/monitoring';
    const centralReader = process.env.TELEMETRY_ENDPOINT || process.env.MONITORING_QUERY_ORIGIN ||
        process.env.TELEMETRY_CERT_DIR || ['ca.pem', 'cert.pem', 'key.pem'].some((file) => existsSync(join(dir, file)));
    const store = instanceTelemetry ?? new LocalTelemetry();
    localTelemetry = centralReader ? undefined : store;
    if (instanceTelemetry) return;
    instanceTelemetry = store;
    store.sample(true);
    setInterval(() => store.sample(), 60000).unref();
    completedRequests.subscribe((value) => {
        const { context, status, durationMs } = value as {
            context: RequestContext;
            status: number;
            durationMs: number;
        };
        const health = context.route === '/api/v2/health' && context.method === 'GET' && status === 200;
        store.record(
            health ? 'api.health' : 'api.request',
            status >= 500 ? 'ERROR' : 'INFO',
            context,
            {
                http_response_status_code: String(status),
                duration_ms: String(durationMs),
            },
            true,
        );
    });
    operationalEvents.subscribe((value) => {
        const e = value as SafeEvent;
        store.record(e.name, e.level, requestContext.getStore(), {
            http_response_status_code: String(e.status ?? ''),
            ...(e.durationMs === undefined ? {} : { duration_ms: String(e.durationMs) }),
        });
    });
    supplierEvents.subscribe((value) => {
        const e = value as SupplierEvent;
        store.record('supplier.' + e.phase, failedSupplier(e) ? 'WARN' : 'INFO', requestContext.getStore(), {
            provider: e.provider,
            attempt_id: e.attemptId,
            business: e.business,
            ...(e.code ? { provider_code: e.code } : {}),
            duration_ms: String(e.durationMs),
            http_response_status_code: String(e.status ?? ''),
        });
    });
    retryEvents.subscribe((value) => {
        const e = value as { key: string; outcome: string; duration: number };
        store.record('queue.retry', e.outcome === 'failed' ? 'ERROR' : 'INFO', requestContext.getStore(), {
            delivery_key: e.key,
            job_outcome: e.outcome,
            duration_ms: String(e.duration),
        });
    });
}
