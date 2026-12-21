import { schedule, retryEvents } from '@/lib/monitoring/schedule';
import { localTelemetry } from '@/lib/monitoring/local';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Agent, request } from 'node:https';
import { join } from 'node:path';
import { canonicalBrandName } from '../brand';
import type { SafeEvent } from './events';
import { operationalEvents } from './events';

import { completedRequests, requestContext, type RequestContext } from './request';

import { supplierEvents, supplierEvidence, type SupplierEvent } from './suppliers';

import { startWorkflows } from './workflow';

import { captureOperationalFailure, startErrorGroups } from './error-groups';

const environment = ['production', 'staging', 'development', 'test'].find(e => e === (process.env.DEPLOY_ENV ?? process.env.NODE_ENV)) ?? 'unknown';
const now = () => (BigInt(Date.now()) * 1_000_000n).toString();
const attr = (key: string, text: string) => ({ key, value: { stringValue: text } });
const numbers = { DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17, FATAL: 21 };
/**
 * The failure classes an alert rule can be written against (#214).
 *
 * Deliberately coarse. A category is enough to decide whether to wake someone; which
 * booking, which card, which supplier reference belongs in the log and the incident row,
 * not in a metric label where it would multiply series without bound.
 */
const FAILURE_CLASSES = ['payment', 'booking', 'supplier', 'job', 'webhook'] as const;

const resource = { attributes: [attr('service.name', 'cheapestgo-api'), attr('deployment.environment.name', environment), attr('service.instance.id', randomUUID())] };
const scope = { name: 'cheapestgo.api' };
type Signal = 'logs' | 'metrics' | 'traces';
type RecordData = Record<string, unknown>;

class Exporter {
    private logs: RecordData[] = [];
    private spans: RecordData[] = [];
    private count = 0;
    private series = new Map<string, { attributes: ReturnType<typeof attr>[]; count: number; duration: number }>();
    /**
     * Failures by class, so an alert can fire on the ones that cost money (#214).
     *
     * `captureOperationalFailure` already sees every payment, booking and supplier failure,
     * and `monitoring_scheduled_jobs` already records every scheduled run — but all of that
     * lands in Postgres and Loki, and there is no Loki ruler. Prometheus therefore had no
     * way to alert on a Stripe failure, a confirmation that never completed, or a job that
     * stopped running. One counter beside the ones already exported closes that, and keeps
     * the carried fields to a category — no identifiers, nothing a log could not already say.
     */
    private failures = new Map<string, number>();
    private dropped = { logs: 0, metrics: 0, traces: 0 };
    private started = now();
    private busy = false;
    private latest?: RequestContext;
    private timer: NodeJS.Timeout;
    private serverErrors = 0;
    private transport: Agent;

    constructor(private endpoint: URL, directory: string) {
        if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
            throw new Error('Invalid monitoring HTTPS endpoint');
        }
        this.transport = new Agent({ keepAlive: true, maxSockets: 3, ca: readFileSync(join(directory, 'ca.pem')),
            cert: readFileSync(join(directory, 'cert.pem')), key: readFileSync(join(directory, 'key.pem')) });
        this.timer = setInterval(() => { void this.flush(); }, 1000);
        this.timer.unref();
    }

    dropLog(count = 1) { this.dropped.logs += count; }

    log(event: SafeEvent, context?: RequestContext, attributes: RecordData[] = []): void {
        if (this.logs.length >= 256) { this.dropped.logs++; return; }
        this.logs.push({ timeUnixNano: now(), severityText: event.level, severityNumber: numbers[event.level],
            body: { stringValue: event.name }, attributes: [
                ...attributes,
                ...(context?.workflowId ? [attr('workflow.id', context.workflowId)] : []),
                ...(context?.paymentKey ? [attr('payment.link', context.paymentKey)] : []),
                ...(event.status === undefined ? [] : [{ key: 'http.response.status_code', value: { intValue: String(event.status) } }]),
                ...(context ? [attr('request.id', context.requestId)] : []),
            ], ...(context ? { traceId: context.traceId, spanId: context.spanId } : {}) });
    }

    /** One failure of a kind worth waking someone for. */
    failure(category: string): void {
        if (!FAILURE_CLASSES.includes(category as never)) return;
        this.failures.set(category, (this.failures.get(category) ?? 0) + 1);
    }

    completed(context: RequestContext, status: number, durationMs: number): void {
        if (status >= 500 && status < 600 && context.route !== '/api/v2/health/ready') this.serverErrors++;
        const health = context.route === '/api/v2/health' && context.method === 'GET' && status === 200;
        if (health) { this.count++; this.latest = context; }
        const labels = [attr('http.route', context.route), attr('http.request.method', context.method),
            attr('http.status_class', Math.floor(status / 100) + 'xx')];
        const key = [context.method, context.route, Math.floor(status / 100)].join(' ');
        const series = this.series.get(key) ?? { attributes: labels, count: 0, duration: 0 };
        series.count++;
        series.duration += durationMs;
        this.series.set(key, series);
        const attributes = [...labels, { key: 'duration.ms', value: { doubleValue: durationMs } }];
        const stage = /\/search(?:\/stream)?$/.test(context.route) ? 'search' :
            /\/(prebook|revalidate|offers\/:offerId|property\/:id)$/.test(context.route) ? 'selection' : undefined;
        if (context.workflowId && stage) attributes.push(attr('workflow.stage', stage));
        if (status >= 400) attributes.push(attr('error.category', context.errorCategory ?? (status < 500 ? 'client' : 'backend')),
            attr('error.kind', context.errorKind ?? `HTTP_${status}`));
        if (status >= 400 && context.errorSite) attributes.push(attr('error.site', context.errorSite));
        if (context.scheduled) attributes.push(attr('job.source','supercronic'));
        if (context.deliveryKey) attributes.push(attr('delivery.key', context.deliveryKey));
        this.log({ level: status >= 500 ? 'ERROR' : 'INFO', name: health ? 'api.health' : 'api.request', status }, context, attributes);
        if (this.spans.length >= 256) { this.dropped.traces++; return; }
        this.spans.push({ traceId: context.traceId, spanId: context.spanId, name: context.method + ' ' + context.route, kind: 2, ...(status >= 500 ? { status: { code: 2 } } : {}),
            startTimeUnixNano: context.start, endTimeUnixNano: String(BigInt(context.start) + BigInt(Math.round(durationMs * 1e6))),
            attributes: [...attributes, attr('request.id', context.requestId), { key: 'http.response.status_code', value: { intValue: String(status) } }] });
    }

    private post(signal: Signal, data: RecordData, items: number): Promise<void> {
        return new Promise(resolve => {
            const req = request(new URL('/v1/'+signal, this.endpoint), { method: 'POST', agent: this.transport,
                headers: { 'Content-Type': 'application/json' } }, res => {
                let reply = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { if (reply.length < 8192) reply += chunk; });
                res.on('end', () => {
                    clearTimeout(deadline);
                    try {
                        if (res.statusCode !== 200) throw new Error();
                        const partial = JSON.parse(reply || '{}').partialSuccess;
                        const rejected = Number(partial?.rejectedSpans ?? partial?.rejectedLogRecords ?? partial?.rejectedDataPoints ?? 0);
                        if (Number.isFinite(rejected)) this.dropped[signal] += Math.min(items, Math.max(0, rejected));
                    } catch { this.dropped[signal] += items; }
                    resolve();
                });
                res.on('error', () => req.destroy(new Error('Incomplete telemetry response')));
            });
            const deadline = setTimeout(() => req.destroy(new Error('Telemetry deadline')), 3000);
            req.on('error', () => { clearTimeout(deadline); this.dropped[signal] += items; resolve(); });
            req.end(JSON.stringify(data));
        });
    }

    private async flush(): Promise<void> {
        if (this.busy) return;
        this.busy = true;
        try {
            const logs = this.logs.splice(0), spans = this.spans.splice(0);
            const latest = this.latest;
            this.latest = undefined;
            const timeUnixNano = now();
            const point = (value: number) => ({ asInt: String(value), startTimeUnixNano: this.started, timeUnixNano });
            const sum = (name: string, dataPoints: RecordData[]) => ({ name, sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints } });
            const metrics = [sum('cheapestgo_health_requests', [{ ...point(this.count), ...(latest ? { exemplars: [{
                asInt: '1', timeUnixNano: latest.start, traceId: latest.traceId, spanId: latest.spanId,
            }] } : {}) }]), sum('cheapestgo_telemetry_dropped', (Object.entries(this.dropped)).map(([signal, value]) =>
                ({ ...point(value), attributes: [attr('signal', signal)] })))];
            const routes = Array.from(this.series.values());
            metrics.push(sum('cheapestgo_http_requests', routes.map(r => ({ ...point(r.count), attributes: r.attributes }))));
            metrics.push(sum('cheapestgo_http_duration_ms', routes.map(r => ({ startTimeUnixNano: this.started, timeUnixNano,
                asDouble: r.duration, attributes: r.attributes }))));
            const evidence = supplierEvidence();
            // Initialize each counter at zero, including on a quiet service. Both production brands
            // can export to the same collector, so the alert must carry its own tenant label.
            const deployment = [attr('brand', canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME).toLowerCase()),
                attr('environment', environment)];
            metrics.push(sum('cheapestgo_api_server_errors', [{ ...point(this.serverErrors), attributes: deployment }]));
            // Zero-initialised for every class, so `increase()` has a baseline on a quiet
            // service and a rule does not go stale waiting for a first failure to exist.
            metrics.push(sum('cheapestgo_operational_failures', FAILURE_CLASSES.map(category => ({
                ...point(this.failures.get(category) ?? 0), attributes: [...deployment, attr('category', category)],
            }))));
            metrics.push(sum('cheapestgo_provider_failures', evidence.map(e => ({ ...point(e.failures ?? 0),
                attributes: [...deployment, attr('provider', e.provider)] }))));
            const metricData = [...metrics as RecordData[], { name: 'cheapestgo_supplier_evidence_seconds', gauge: {
                dataPoints: evidence.flatMap(e => (['success', 'failure'] as const).map(outcome => ({
                    timeUnixNano, asDouble: e[outcome] ?? 0, attributes: [attr('provider', e.provider), attr('outcome', outcome)],
                }))),
            } }, { name: 'cheapestgo_supplier_active', gauge: { dataPoints: [
                ...evidence.map(e => ({ timeUnixNano, asInt: '1', attributes: [attr('provider', e.provider)] })),
                ...['rakuten', 'mystifly_search'].map(provider => ({ timeUnixNano, asInt: '0', attributes: [attr('provider', provider)] })),
            ] } }];
            await Promise.all([
                this.post('metrics', { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: metricData }] }] }, 7 + 4 * evidence.length + 2 * routes.length),
                ...(logs.length ? [this.post('logs', { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: logs }] }] }, logs.length)] : []),
                ...(spans.length ? [this.post('traces', { resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }] }, spans.length)] : []),
            ]);
        } finally { this.busy = false; }
    }
}

let exporter: Exporter | undefined;
let configured = false;

/**
 * Start monitoring. The OTLP exporter is the optional part of it; the rest is not.
 *
 * This used to return on its first line unless `TELEMETRY_ENDPOINT` was set, which took
 * everything below out with it — including `startErrorGroups` and the
 * `monitoring_scheduled_jobs` write. Production has no telemetry endpoint (there is nowhere
 * to run the collector yet, see docs/runbooks/monitoring-host.md), so `captureException` has
 * been a no-op there since it was written: `monitoring_error_groups` held zero rows all-time,
 * the staff console's error page had nothing to show, and the scheduled-jobs page could not
 * report that `duffel-balance-check` had answered 500 every six hours for weeks.
 *
 * Both of those write to Postgres and are read by the staff console. Neither needs a
 * collector, so neither waits for one. Only the `Exporter` does, and it is guarded on its own
 * — a missing endpoint or an unreadable certificate now costs the OTLP stream and nothing else.
 */
export function configureMonitoring(): void {
    if (configured) return;
    configured = true;

    if (process.env.TELEMETRY_ENDPOINT) {
        try {
            exporter = new Exporter(new URL(process.env.TELEMETRY_ENDPOINT), process.env.TELEMETRY_CERT_DIR ?? '/run/monitoring');
        } catch {
            console.error('[monitoring] Export disabled: check HTTPS endpoint and certificate files');
        }
    }

    try {
        operationalEvents.subscribe(value => {
            const e = value as SafeEvent;
            // A webhook we could not verify is a delivery that will be retried or lost.
            if (e.name === 'webhook.invalid') exporter?.failure('webhook');
            exporter?.log(e, requestContext.getStore(), e.durationMs === undefined ? [] :
                [{ key: 'duration.ms', value: { doubleValue: e.durationMs } }]);
        });
        const workflows = startWorkflows(e => {
            if (e.outcome === 'failed') captureOperationalFailure(e.stage === 'payment' ? 'payment' : 'booking', e.stage, e.outcome, e.context);
            if (e.outcome === 'failed') exporter?.failure(e.stage === 'payment' ? 'payment' : 'booking');
            exporter?.log({ level: e.outcome === 'failed' ? 'ERROR' : 'INFO', name: 'booking.workflow' }, e.context,
            [attr('workflow.stage', e.stage), attr('workflow.outcome', e.outcome)]);
        }, () => exporter?.dropLog());
        startErrorGroups(workflows.sql, (g, count) => exporter?.log({ level: 'ERROR', name: 'error.group' }, g.context, [
            attr('error.group', g.fingerprint), attr('error.category', g.category), attr('error.operation', g.operation),
            ...(g.site ? [attr('error.site', g.site)] : []), attr('error.kind', g.kind), { key: 'error.count', value: { intValue: count } },
        ]), n => exporter?.dropLog(n));
        supplierEvents.subscribe(value => {
            const e = value as SupplierEvent;
            if ((e.business === 'failed' || e.business === 'timeout') && (e.phase === 'attempt' || (e.status ?? 0) < 400)) {
                captureOperationalFailure(e.provider === 'stripe' ? 'payment' : 'supplier', `${e.provider}.${e.operation}`, e.code ?? e.business);
                exporter?.failure(e.provider === 'stripe' ? 'payment' : 'supplier');
            }
            exporter?.log({ level: e.business === 'failed' || e.business === 'timeout' ? 'WARN' : 'INFO',
                name: `supplier.${e.phase}`, status: e.status }, requestContext.getStore(), [attr('provider', e.provider),
                attr('operation', e.operation), attr('attempt.id', e.attemptId), attr('transport', e.transport), attr('business', e.business),
                { key: 'duration.ms', value: { doubleValue: e.durationMs } }, ...(e.code ? [attr('provider.code', e.code)] : [])]);
        });
        retryEvents.subscribe(value => {
            const e = value as {key:string; outcome:string; duration:number};
            if (e.outcome === 'failed') exporter?.failure('job');
            exporter?.log({level:e.outcome==='failed' ? 'ERROR' : 'INFO', name:'queue.retry'}, requestContext.getStore(),
                [attr('delivery.key', e.key), attr('job.outcome', e.outcome), {key:'duration.ms',value:{doubleValue:e.duration}}]);
        });
        const scheduled = new Set(schedule().map(s=>s.endpoint));
        let pending = 0;
        completedRequests.subscribe(value => {
            const { context, status, durationMs } = value as { context: RequestContext; status: number; durationMs: number };
            exporter?.completed(context, status, durationMs);
            if (context.scheduled && scheduled.has(context.route) && pending < 32) {
                pending++;
                const at = new Date(), ok = status >= 200 && status < 400 ? at : null;
                // A scheduled route that answered with an error ran and failed. One that stops
                // answering at all is caught by the staleness rule, which reads `last_success`.
                if (!ok) exporter?.failure('job');
                void workflows.sql`INSERT INTO monitoring_scheduled_jobs (endpoint,last_run,status,duration_ms,last_success)
                    VALUES (${context.route},${at},${status},${durationMs},${ok}) ON CONFLICT (endpoint) DO UPDATE SET
                    last_run=greatest(excluded.last_run,monitoring_scheduled_jobs.last_run),
                    status=CASE WHEN excluded.last_run >= monitoring_scheduled_jobs.last_run THEN excluded.status ELSE monitoring_scheduled_jobs.status END,
                    duration_ms=CASE WHEN excluded.last_run >= monitoring_scheduled_jobs.last_run THEN excluded.duration_ms ELSE monitoring_scheduled_jobs.duration_ms END,
                    last_success=greatest(excluded.last_success,monitoring_scheduled_jobs.last_success)`
                    .catch(()=>exporter?.dropLog()).finally(()=>{pending--;});
            }
        });
    } catch (err) {
        // Reached when the subscriptions or the workflow pool cannot be set up — a bad
        // DATABASE_URL, most likely. Named for what it costs, because the old wording
        // ("Export disabled: check HTTPS endpoint and certificate files") now belongs to the
        // exporter's own guard above and would point at the wrong thing from here.
        console.error('[monitoring] Disabled: error groups and scheduled-job tracking will not record', err);
    }
}

export function recordClientEvent(event: { surface: string; kind: string; requestId: string }): void {
    // The surface and the kind go to BOTH sinks. They used to go only to the exporter, which
    // is not configured in production, so every client error reached the staff console as a
    // bare `client.error` with no way to tell a crash on someone's phone from one in a tab.
    const fields = {
        client_surface: event.surface,
        error_kind:     event.kind,
        error_category: 'client',
    };
    localTelemetry?.record('client.error', 'WARN', requestContext.getStore(), fields);
    exporter?.log({ level: 'WARN', name: 'client.error' }, requestContext.getStore(), [
        attr('client.surface', event.surface), attr('client.kind', event.kind), attr('client.request_id', event.requestId),
    ]);
}
