import { z } from 'zod';
import { bounds, instant, iso, metric, ranges, readSource, MonitoringIdentityMissing, type Filters } from './source';
import { failedStatus, logRows, providers, requests, selector } from './events';

export const measures = {
    'CPU (%)':
        '100 * (1 - sum by(instance)(rate(cheapestgo_host_cpu_seconds_total{mode="idle"}[5m])) / sum by(instance)(rate(cheapestgo_host_cpu_seconds_total[5m])))',
    'Memory (%)':
        '100 * (1 - sum by(instance)(cheapestgo_host_memory_bytes{kind="MemAvailable"}) / sum by(instance)(cheapestgo_host_memory_bytes{kind="MemTotal"}))',
    'Disk (%)':
        '100 * (1 - sum by(instance,mount)(cheapestgo_host_disk_bytes{kind="available"}) / sum by(instance,mount)(cheapestgo_host_disk_bytes{kind="total"}))',
    'Network (bytes/s)': 'sum by(instance,direction)(rate(cheapestgo_host_network_bytes_total[5m]))',
    'Database availability': 'cheapestgo_database_available',
    'Database connections': 'cheapestgo_database_connections',
    'Container running': 'cheapestgo_container_running',
    'Container CPU (%)': 'cheapestgo_container_cpu_percent',
    'Container memory (%)': 'cheapestgo_container_memory_percent',
};
const matrix = z.object({
    status: z.literal('success'),
    data: z.object({ result: z.array(z.object({ metric: z.record(z.string()), values: z.array(instant) })) }),
});
export async function infrastructure(q: Filters) {
    const { start, end } = bounds(q);
    const metrics = await Promise.all(
        Object.entries(measures).map(async ([name, query]) => {
            const raw = matrix.parse(
                await readSource('prometheus', '/api/v1/query_range', {
                    query,
                    start: String(start / 1000),
                    end: String(end / 1000),
                    step: String(Math.ceil(ranges[q.range] / 90)),
                }),
            );
            return raw.data.result.slice(0, 64).map((s) => ({
                name,
                target: ['instance', 'mount', 'direction', 'container']
                    .map((k) => s.metric[k])
                    .filter((v) => v && /^[\w./:-]{1,128}$/.test(v))
                    .join(' · '),
                points: s.values.filter((v) => Number.isFinite(Number(v[1]))).map(([t, v]) => [t, Number(v)]),
            }));
        }),
    );
    return { series: metrics.flat().filter((s) => s.points.length), end };
}
const alert = z.object({
    labels: z.object({ alertname: z.string(), severity: z.string().optional(), provider: z.string().optional() }),
    startsAt: z.string().datetime({ offset: true }),
    status: z.object({ state: z.string() }),
});
export async function incidents() {
    const alerts = z.array(alert).parse(
        await readSource('alertmanager', '/api/v2/alerts', {
            active: 'true',
            inhibited: 'true',
            silenced: 'true',
            unprocessed: 'true',
        }),
    );
    return {
        total: alerts.length,
        rows: alerts.slice(0, 100).map((a) => ({
            name: /^[A-Za-z][\w ]{0,79}$/.test(a.labels.alertname) ? a.labels.alertname : 'Alert',
            severity: ['critical', 'warning', 'info'].includes(a.labels.severity ?? '') ? a.labels.severity : null,
            provider: providers.includes(a.labels.provider ?? '') ? a.labels.provider : null,
            time: a.startsAt,
            state: ['active', 'suppressed', 'unprocessed'].includes(a.status.state) ? a.status.state : 'unknown',
        })),
    };
}
export async function rules() {
    const reply = z
        .object({
            status: z.literal('success'),
            data: z.object({
                groups: z.array(
                    z.object({ rules: z.array(z.object({ name: z.string(), state: z.string().optional() })) }),
                ),
            }),
        })
        .parse(await readSource('prometheus', '/api/v1/rules', { type: 'alert' }));
    return {
        rows: reply.data.groups
            .flatMap((g) => g.rules)
            .slice(0, 100)
            .map((r) => ({
                name: /^[A-Za-z][\w ]{0,79}$/.test(r.name) ? r.name : 'Alert rule',
                state: ['inactive', 'pending', 'firing'].includes(r.state ?? '') ? r.state : null,
            })),
    };
}
async function requestSummary(q: Filters) {
    const { end } = bounds(q),
        base = selector(q) + requests;
    const count = (filter = '') => `sum(count_over_time(${base}${filter} [${q.range}]))`;
    const duration = `${base} | unwrap duration_ms | __error__="" [${q.range}]`;
    const values = await Promise.all(
        [
            count(),
            count(failedStatus),
            `avg_over_time(${duration}) by ()`,
            `quantile_over_time(0.95, ${duration}) by ()`,
            `quantile_over_time(0.99, ${duration}) by ()`,
        ].map(async (query) => {
            const [v] = await metric('loki', query, end);
            return v && Number.isFinite(Number(v.value[1])) ? Number(v.value[1]) : null;
        }),
    );
    const latest = await logRows({ ...q, sort: 'newest' }, requests, 1);
    const [total, failed, average, p95, p99] = values;
    const [health] = (
        await logRows(
            { ...q, service: 'cheapestgo-api', sort: 'newest' },
            requests + ' | http_route=~"/api/v2/health(/ready)?"',
            1,
        )
    ).rows;
    return {
        availability: health ? { status: health.status, observed: health.time } : null,
        total: total ?? 0,
        failed: failed ?? 0,
        succeeded: (total ?? 0) - (failed ?? 0),
        average,
        p95,
        p99,
        errorRate: total ? (100 * (failed ?? 0)) / total : null,
        observed: latest.rows[0]?.time ?? null,
    };
}
const finite = (n: unknown) => (Number.isFinite(Number(n)) ? Number(n) : null);
async function platform(q: Filters) {
    const { end } = bounds(q);
    const entries = await Promise.all(
        Object.entries({
            'Database availability': 'min(cheapestgo_database_available)',
            'CPU (%)': `max(${measures['CPU (%)']})`,
            'Memory (%)': `max(${measures['Memory (%)']})`,
            'Disk (%)': `max(${measures['Disk (%)']})`,
            'Last infrastructure sample': 'max(max_over_time(timestamp(cheapestgo_database_available)[24h:1m]))',
            'Last API heartbeat': 'max(timestamp(cheapestgo_health_requests_total))',
        }).map(async ([name, expr]) => {
            const [row] = await metric('prometheus', expr, end);
            return [name, row ? finite(row.value[1]) : null] as const;
        }),
    );
    return Object.fromEntries(entries);
}
export async function providerStatus(q: Filters) {
    const { end } = bounds(q);
    const [active, times] = await Promise.all([
        metric('prometheus', 'max by(provider)(cheapestgo_supplier_active)', end),
        metric(
            'prometheus',
            `max by(provider,outcome)(max_over_time(cheapestgo_supplier_evidence_seconds[${q.range}]))`,
            end,
        ),
    ]);
    return active
        .filter((r) => providers.includes(r.metric.provider))
        .map((r) => {
            const evidence = (outcome: string) => {
                const seconds = Number(
                    times.find((t) => t.metric.provider === r.metric.provider && t.metric.outcome === outcome)
                        ?.value[1],
                );
                return seconds > 0 ? iso(seconds * 1000) : null;
            };
            const success = evidence('success'),
                failure = evidence('failure');
            const last = [success, failure]
                .filter((v): v is string => v !== null)
                .sort()
                .pop();
            const state =
                Number(r.value[1]) === 0
                    ? 'Inactive'
                    : !last
                      ? 'No observations'
                      : end - Date.parse(last) > 900000
                        ? 'Stale'
                        : last === failure
                          ? 'Failing'
                          : 'Available';
            return { provider: r.metric.provider, state, success, failure };
        });
}
async function available<T>(fn: Promise<T>) {
    try {
        return { available: true as const, data: await fn };
    } catch (error) {
        return { available: false as const, data: null, reason: error instanceof MonitoringIdentityMissing ? 'identity_missing' : 'unavailable' };
    }
}
export async function overview(q: Filters) {
    const snapshot = { ...q, end: bounds(q).end };
    const [traffic, host, alerts, suppliers] = await Promise.all([
        available(requestSummary(snapshot)),
        available(platform(snapshot)),
        available(incidents().then((a) => a.total)),
        available(providerStatus(snapshot)),
    ]);
    return { traffic, host, alerts, suppliers, end: snapshot.end };
}
export async function integrations(q: Filters) {
    const { end } = bounds(q);
    const start = selector(q);
    const attempt = `${start} |= "supplier.attempt"`,
        result = `${start} |= "supplier.result"`;
    const count = (stream: string) =>
        `sum by(provider,business)(count_over_time(${stream} | keep provider,business [${q.range}]))`;
    const duration = `${attempt} | unwrap duration_ms | __error__="" [${q.range}]`;
    // Transport failures are already counted on the attempt. A successful HTTP transport can
    // still fail when the supplier's business response is decoded (including an HTTP 200).
    const [attempts, results, average, p95, recent, status, alerts] = await Promise.all([
        metric('loki', count(attempt), end),
        metric('loki', count(`${result} | http_response_status_code < 400 | __error__=""`), end),
        metric('loki', `avg_over_time(${duration}) by (provider)`, end),
        metric('loki', `quantile_over_time(0.95,${duration}) by (provider)`, end),
        logRows(q, ' |~ "^supplier[.](attempt|result)$" | business=~"failed|timeout"', 100),
        available(providerStatus(q)),
        available(incidents()),
    ]);
    const known = new Set([...attempts, ...results].map((r) => r.metric.provider).filter((p) => providers.includes(p)));
    for (const p of status.data ?? []) known.add(p.provider);
    const sum = (rows: typeof attempts, provider: string, outcomes?: string[]) =>
        rows
            .filter((r) => r.metric.provider === provider && (!outcomes || outcomes.includes(r.metric.business)))
            .reduce((n, r) => n + Number(r.value[1]), 0);
    const latency = (rows: typeof average, provider: string) => {
        const row = rows.find((r) => r.metric.provider === provider);
        return row ? finite(row.value[1]) : null;
    };
    return {
        statusAvailable: status.available,
        alertsAvailable: alerts.available,
        rows: [...known].sort().map((provider) => {
            const evidence = status.data?.find((p) => p.provider === provider),
                total = sum(attempts, provider);
            const countOutcomes = (outcomes: string[]) =>
                sum(attempts, provider, outcomes) + sum(results, provider, outcomes);
            const failures = countOutcomes(['failed', 'timeout']);
            const seen = new Set<string>();
            const failed = recent.rows.filter((r) => {
                if (r.provider !== provider || !r.attempt || seen.has(r.attempt)) return false;
                seen.add(r.attempt);
                return true;
            });
            return {
                provider,
                total,
                successes: countOutcomes(['success']),
                failures,
                timeouts: countOutcomes(['timeout']),
                failureRate: total ? (100 * failures) / total : null,
                average: latency(average, provider),
                p95: latency(p95, provider),
                state: evidence?.state ?? 'No status sample',
                success: evidence?.success ?? null,
                failure: evidence?.failure ?? failed[0]?.time ?? null,
                codes: [
                    ...new Set(
                        recent.rows.filter((r) => r.provider === provider).flatMap((r) => (r.code ? [r.code] : [])),
                    ),
                ],
                recentFailures: failed.slice(0, 5).map((r) => ({ time: r.time, code: r.code, status: r.status })),
                incidents: alerts.data?.rows.filter((a) => a.provider === provider).map((a) => a.name) ?? [],
            };
        }),
    };
}
