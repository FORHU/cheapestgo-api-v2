import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Agent, request } from 'node:https';
import { join } from 'node:path';
import type { SafeEvent } from './events';
import { operationalEvents } from './events';

const route = 'GET /api/v2/health';
const now = () => (BigInt(Date.now()) * 1_000_000n).toString();
const attr = (key: string, text: string) => ({ key, value: { stringValue: text } });
const numbers = { DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17, FATAL: 21 };
const resource = { attributes: [attr('service.name', 'cheapestgo-api'), attr('service.instance.id', randomUUID())] };
const scope = { name: 'cheapestgo.api' };
type Signal = 'logs' | 'metrics' | 'traces';
type RecordData = Record<string, unknown>;

interface Correlation { requestId: string; traceId: string; spanId: string; start: string }

// IDs are always minted here. No incoming header, baggage, URL or request object crosses this boundary.
export function startHealthRequest(): Correlation {
    return { requestId: randomUUID(), traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'), start: now() };
}

class Exporter {
    private logs: RecordData[] = [];
    private spans: RecordData[] = [];
    private count = 0;
    private dropped = { logs: 0, metrics: 0, traces: 0 };
    private started = now();
    private busy = false;
    private latest?: Correlation;
    private timer: NodeJS.Timeout;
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

    log(event: SafeEvent, context?: Correlation): void {
        if (this.logs.length >= 256) { this.dropped.logs++; return; }
        this.logs.push({ timeUnixNano: now(), severityText: event.level, severityNumber: numbers[event.level],
            body: { stringValue: event.name }, attributes: [
                ...(event.status === undefined ? [] : [{ key: 'http.response.status_code', value: { intValue: String(event.status) } }]),
                ...(context ? [attr('request.id', context.requestId)] : []),
            ], ...(context ? { traceId: context.traceId, spanId: context.spanId } : {}) });
    }

    health(context: Correlation): void {
        this.count++;
        this.latest = context;
        this.log({ level: 'INFO', name: 'api.health', status: 200 }, context);
        if (this.spans.length >= 256) { this.dropped.traces++; return; }
        this.spans.push({ traceId: context.traceId, spanId: context.spanId, name: route, kind: 2,
            startTimeUnixNano: context.start, endTimeUnixNano: now(), attributes: [attr('request.id', context.requestId)] });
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
            await Promise.all([
                this.post('metrics', { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics }] }] }, 4),
                ...(logs.length ? [this.post('logs', { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: logs }] }] }, logs.length)] : []),
                ...(spans.length ? [this.post('traces', { resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }] }, spans.length)] : []),
            ]);
        } finally { this.busy = false; }
    }
}

let exporter: Exporter | undefined;
export function configureMonitoring(): void {
    if (!process.env.TELEMETRY_ENDPOINT || exporter) return;
    try {
        exporter = new Exporter(new URL(process.env.TELEMETRY_ENDPOINT), process.env.TELEMETRY_CERT_DIR ?? '/run/monitoring');
        operationalEvents.subscribe(value => exporter?.log(value as SafeEvent));
    } catch {
        console.error('[monitoring] Export disabled: check HTTPS endpoint and certificate files');
    }
}
export function finishHealthRequest(context: Correlation): void { exporter?.health(context); }
