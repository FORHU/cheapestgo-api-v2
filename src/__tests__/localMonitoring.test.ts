import express from 'express';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { LocalTelemetry, localTelemetry, configureLocalTelemetry, telemetryForBrand } from '@/lib/monitoring/local';
import { filters } from '@/lib/monitoring/source';
import { instrumentRequests, type RequestContext } from '@/lib/observability/request';
import { emitEvent } from '@/lib/observability/events';
import { attempt } from '@/lib/observability/suppliers';

const query = filters.parse({});
const context = (): RequestContext => ({
    route: '/api/v2/cron/test',
    method: 'GET',
    start: String(BigInt(Date.now()) * 1000000n),
    requestId: randomUUID(),
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    scheduled: true,
});

describe('monitoring a standalone API process', () => {
    it('keeps the central reader for All brands and retains this storefront’s events for scoped views', () => {
        vi.stubEnv('MONITORING_QUERY_ORIGIN', 'https://reader.example.test');
        try {
            configureLocalTelemetry();
            expect(localTelemetry).toBeUndefined();
            expect(telemetryForBrand('All')).toBeUndefined();
            const scoped = telemetryForBrand('CheapestGo');
            expect(scoped).toBeInstanceOf(LocalTelemetry);
            configureLocalTelemetry();
            expect(telemetryForBrand('CheapestGo')).toBe(scoped);
            emitEvent('WARN', 'audit.write_failed');
            expect(scoped!.page(query, 'logs').rows.filter(row => row.event === 'audit.write_failed')).toHaveLength(1);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('records a real request, supplier outcome and log, and resolves the trace without credentials', async () => {
        vi.stubEnv('MONITORING_QUERY_ORIGIN', '');
        vi.stubEnv('TELEMETRY_ENDPOINT', '');
        vi.stubEnv('TELEMETRY_CERT_DIR', undefined);
        const app = express(),
            routes = express.Router();
        routes.get('/hotels/:id', (_req, res) => {
            attempt('travelgatex', 'lookup')('attempt', 'http', 'failed', 503);
            emitEvent('WARN', 'audit.write_failed');
            res.sendStatus(503);
        });
        app.use(instrumentRequests([['/api/v2', routes]]));
        app.use('/api/v2', routes);
        configureLocalTelemetry();
        const server = app.listen(0, '127.0.0.1');
        try {
            if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
            const response = await fetch(
                'http://127.0.0.1:' +
                    (server.address() as AddressInfo).port +
                    '/api/v2/hotels/secret-passenger?card=secret-card',
                {
                    headers: { authorization: 'Bearer secret-token' },
                },
            );
            expect(response.status).toBe(503);
            const store = localTelemetry!,
                end = Date.now();
            const summary = store.overview({ ...query, end }, true);
            expect(summary.traffic.data).toMatchObject({
                total: 1,
                failed: 1,
                succeeded: 0,
            });
            const page = store.page(
                {
                    ...query,
                    end,
                    status: 'failed',
                    method: 'GET',
                    endpoint: '/api/v2/hotels/:id',
                },
                'apis',
            );
            expect(page.rows).toHaveLength(1);
            const [row] = page.rows;
            expect(row.requestId).toBe(response.headers.get('x-request-id'));
            expect(store.trace(row.traceId!)).toMatchObject({
                retained: true,
                spans: [{ status: 503, endpoint: row.endpoint }],
            });
            const logs = store.page({ ...query, end, trace: row.traceId! }, 'logs');
            expect(logs.rows.map((r) => r.event)).toEqual(
                expect.arrayContaining(['api.request', 'supplier.attempt', 'audit.write_failed']),
            );
            expect(JSON.stringify(logs)).not.toMatch(/secret-passenger|secret-card|secret-token/);
            expect(store.integrations(query).rows[0]).toMatchObject({
                provider: 'travelgatex',
                total: 1,
                failures: 1,
            });
            expect(store.recentErrors(query)[0]).toMatchObject({
                operation: row.endpoint,
                count: 1,
            });
            expect(store.describe({ ...query, service: 'airanggo-web' }).serviceObserved).toBe(false);
            expect(store.page({ ...query, service: 'airanggo-web' }, 'apis').rows).toEqual([]);
            expect(store.infrastructure(query).series[0].points[0][1]).toBeGreaterThan(0);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            vi.unstubAllEnvs();
        }
    });

    it('bounds retained data across rollover, expired windows, filtering, paging, ordering and scheduled runs', () => {
        vi.useFakeTimers();
        try {
            const store = new LocalTelemetry(),
                ctx = context();
            for (let i = 0; i < 1001; i++) {
                vi.advanceTimersByTime(1);
                store.record(
                    'api.request',
                    'INFO',
                    ctx,
                    {
                        duration_ms: String(i),
                        http_response_status_code: i === 1000 ? '429' : '200',
                    },
                    true,
                );
            }
            const end = Date.now() - 1;
            expect(store.page(query, 'apis').total).toBe(1000);
            expect(store.page({ ...query, end, status: 'failed' }, 'apis').total).toBe(0);
            expect(store.page({ ...query, status: '4xx' }, 'apis').total).toBe(1);
            expect(store.page({ ...query, sort: 'oldest', page: 2 }, 'jobs').rows[0].duration).toBe(26);
            for (const pageSize of [10, 25, 50] as const) {
                const last = store.page(filters.parse({ pageSize, page: 1000 / pageSize, sort: 'oldest' }), 'apis');
                expect(last.rows).toHaveLength(pageSize);
                expect(last.rows[pageSize - 1].duration).toBe(1000);
                expect(filters.safeParse({ pageSize, page: 1000 / pageSize + 1 }).success).toBe(false);
            }
            expect(filters.safeParse({ pageSize: 1000 }).success).toBe(false);
            const timeline = store.overview(query, true).traffic.data.timeline!;
            expect(timeline).toHaveLength(12);
            expect(timeline[0].coverage).toBe('none');
            expect(timeline[11]).toMatchObject({ coverage: 'partial', failed: 1, succeeded: 999 });
            expect(store.page({ ...query, sort: 'slowest' }, 'apis').rows[0].duration).toBe(1000);
            expect(store.lastJob(ctx.route)).toMatchObject({
                status: 429,
                last_success: new Date(end),
            });
            vi.advanceTimersByTime(86400001);
            expect(store.page({ ...query, range: '24h' }, 'apis').rows).toEqual([]);
            expect(store.trace(ctx.traceId).retained).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('distinguishes insufficient coverage, active errors and recovered checks', () => {
        vi.useFakeTimers();
        try {
            const store = new LocalTelemetry();
            expect(store.checks(false).map((rule) => rule.state)).toEqual(['Active', 'Insufficient history']);
            const ctx = context();
            for (let i = 0; i < 5; i++) {
                store.record('api.request', 'ERROR', ctx, { http_response_status_code: '503' }, true);
            }
            expect(store.checks(true).map((rule) => rule.state)).toEqual(['Clear', 'Active']);
            expect(store.overview(query, true).alerts.data).toBe(1);
            vi.advanceTimersByTime(900000);
            store.record('api.request', 'INFO', ctx, { http_response_status_code: '200' }, true);
            const bins = store.overview({ ...query, range: '15m' }, true).traffic.data.timeline!;
            expect(bins.every((b) => b.coverage === 'full')).toBe(true);
            expect(bins[0].failed).toBe(5);
            expect(bins.slice(1, -1).every((b) => b.succeeded + b.failed === 0)).toBe(true);
            expect(bins[11].succeeded).toBe(1);
            vi.advanceTimersByTime(300001);
            expect(store.checks(true).map((rule) => rule.state)).toEqual(['Clear', 'Clear']);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('a client error says which client it came from', () => {
    /**
     * `recordClientEvent` used to pass the surface and the kind to the OTLP exporter only, and
     * call `record()` with no fields at all. The exporter is not configured in production, so
     * every client error reached the staff console as a bare `client.error` — no way to tell a
     * crash on a guest's phone from one in a tab, which is what made the mobile app look as
     * though it had never been connected.
     */
    it('keeps the surface, the kind and the category on the row the console reads', () => {
        const store = new LocalTelemetry();
        store.record('client.error', 'WARN', undefined, {
            client_surface: 'flutter',
            error_kind:     'network',
            error_category: 'client',
        });

        const [row] = store.page(query, 'logs').rows.filter((r) => r.event === 'client.error');
        expect(row).toMatchObject({ surface: 'flutter', kind: 'network', category: 'client' });
        // The service is still this API: it received the report, it did not make the mistake.
        expect(row.service).toBe('cheapestgo-api');
    });

    it('finds it by free-text search, which is how anyone would look for the app', () => {
        const store = new LocalTelemetry();
        store.record('client.error', 'WARN', undefined, { client_surface: 'flutter', error_kind: 'http' });
        store.record('client.error', 'WARN', undefined, { client_surface: 'airanggo', error_kind: 'http' });

        expect(store.page({ ...query, search: 'flutter' }, 'logs').rows).toHaveLength(1);
        expect(store.page({ ...query, search: 'airanggo' }, 'logs').rows).toHaveLength(1);
    });

    it('refuses a surface it does not know, rather than passing it to the console', () => {
        const store = new LocalTelemetry();
        store.record('client.error', 'WARN', undefined, { client_surface: '<script>', error_kind: 'nonsense' });

        const [row] = store.page(query, 'logs').rows.filter((r) => r.event === 'client.error');
        expect(row.surface).toBeNull();
        // `kind` keeps its own long-standing fallback: an unrecognised value becomes 'other'
        // rather than null, so the row still says a kind was sent without repeating it.
        expect(row.kind).toBe('other');
    });
});
