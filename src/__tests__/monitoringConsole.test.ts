import { describe, expect, it, vi } from 'vitest';
import * as source from '@/lib/monitoring/source';
import { overview } from '@/lib/monitoring/metrics';
import { expression, project } from '@/lib/monitoring/events';
import { lastScheduled, schedule } from '@/lib/monitoring/schedule';

const { bounds, filters, readerOrigin } = source;

describe('staff monitoring projections and budgets', () => {
    it('keeps source credentials and arbitrary attributes out of diagnostic rows', () => {
        const marker = 'sensitive_private_value';
        const row = project(marker, '1800000000000000000', {
            password: marker,
            http_route: '/path?token=' + marker,
            error_kind: marker,
            provider_code: marker,
            request_id: marker,
            stack: marker,
        });
        expect(JSON.stringify(row)).not.toContain(marker);
    });
    it('uses a configured private HTTPS reader without accepting credentials or query paths', () => {
        expect(readerOrigin('https://telemetry.example.test:8443').hostname).toBe('telemetry.example.test');
        for (const address of [
            'http://reader',
            'https://user:password@reader',
            'https://reader/path',
            'https://reader/?secret=value',
        ])
            expect(() => readerOrigin(address)).toThrow();
    });
    it('bounds history, query syntax, traversal and result offsets', () => {
        for (const q of [
            { range: '3d' },
            { page: '41' },
            { service: 'arbitrary' },
            { endpoint: '/path?q=token' },
            { query: 'anything' },
            { trace: 'invalid' },
            { status: 'failure' },
        ])
            expect(filters.safeParse(q).success).toBe(false);
        expect(() => bounds(filters.parse({ end: 1 }))).toThrow();
        const query = expression(filters.parse({ status: '5xx', trace: 'f'.repeat(32), method: 'GET' }), '');
        expect(query).toContain('http_request_method="GET"');
        expect(query).toContain('[0-9]{2}');
    });
    it.each([
        ['failed', ' | http_response_status_code=~"[45][0-9]{2}"'],
        ['5xx', ' | http_response_status_code=~"5[0-9]{2}"'],
        ['429', ' | http_response_status_code="429"'],
    ])('filters request status %s within the selected service', (status, predicate) => {
        const q = filters.parse({ service: 'cheapestgo-staff', status });
        expect(expression(q, '')).toBe('{service_name="cheapestgo-staff"}' + predicate);
    });
    it('returns the same snapshot time used by every Overview metric and request lookup', async () => {
        let clock = Date.now();
        const now = vi.spyOn(Date, 'now').mockImplementation(() => ++clock);
        const metrics = vi.spyOn(source, 'metric').mockResolvedValue([]);
        const reads = vi.spyOn(source, 'readSource').mockImplementation(async (service) =>
            service === 'alertmanager' ? [] : { status: 'success', data: { resultType: 'streams', result: [] } },
        );
        try {
            const { end, traffic } = await overview(filters.parse({}));
            expect(traffic.available).toBe(true);
            expect(metrics.mock.calls.length).toBeGreaterThan(0);
            expect(new Set(metrics.mock.calls.map(([, , time]) => time))).toEqual(new Set([end]));
            const logs = reads.mock.calls.filter(([service]) => service === 'loki');
            expect(logs.length).toBeGreaterThan(0);
            expect(new Set(logs.map(([, , params]) => params?.end))).toEqual(new Set([String(end * 1e6)]));
        } finally {
            reads.mockRestore();
            metrics.mockRestore();
            now.mockRestore();
        }
    });
    it('reads the live crontab and computes previous due times in UTC, including weekly and monthly jobs', () => {
        const inventory = schedule(),
            asOf = Date.parse('2026-12-01T03:09:30Z');
        expect(inventory.length).toBeGreaterThanOrEqual(27);
        expect(lastScheduled('0 6 4 * *', asOf)).toBe('2026-11-04T06:00:00.000Z');
        expect(lastScheduled('0 1 * * 0', asOf)).toBe('2026-11-29T01:00:00.000Z');
        expect(lastScheduled('*/5 * * * *', asOf)).toBe('2026-12-01T03:05:00.000Z');
        expect(inventory.every((j) => j.endpoint.startsWith('/api/v2/') && lastScheduled(j.schedule, asOf))).toBe(true);
    });
});
