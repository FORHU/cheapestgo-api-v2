import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Error grouping and scheduled-job tracking must not wait for the OTLP collector.
 *
 * `configureMonitoring` used to return on its first line unless `TELEMETRY_ENDPOINT` was set,
 * which took `startErrorGroups` and the `monitoring_scheduled_jobs` write down with it.
 * Production has no telemetry endpoint, so `captureException` was a no-op there from the day
 * it was written: `monitoring_error_groups` held zero rows all-time and the staff console
 * could not show that `duffel-balance-check` had been answering 500 every six hours.
 *
 * Both of those write to Postgres, which exists, so neither depends on the collector.
 */

const startWorkflows  = vi.fn(() => ({ sql: {} as never }));
const startErrorGroups = vi.fn();

vi.mock('@/lib/observability/workflow', () => ({ startWorkflows }));
vi.mock('@/lib/observability/error-groups', () => ({
    startErrorGroups,
    captureOperationalFailure: vi.fn(),
    captureException: vi.fn(),
    captureDatabaseError: vi.fn(),
}));

const endpoint = process.env.TELEMETRY_ENDPOINT;

beforeEach(() => {
    vi.resetModules();
    startWorkflows.mockClear();
    startErrorGroups.mockClear();
});

afterEach(() => {
    if (endpoint === undefined) delete process.env.TELEMETRY_ENDPOINT;
    else process.env.TELEMETRY_ENDPOINT = endpoint;
});

describe('configureMonitoring', () => {
    it('records error groups even with no telemetry endpoint configured', async () => {
        delete process.env.TELEMETRY_ENDPOINT;

        const { configureMonitoring } = await import('@/lib/observability/exporter');
        configureMonitoring();

        // The regression: both of these used to be skipped entirely on production.
        expect(startWorkflows).toHaveBeenCalledOnce();
        expect(startErrorGroups).toHaveBeenCalledOnce();
    });

    it('still records them when the endpoint is set but unusable', async () => {
        // Not a URL, so constructing the exporter throws. That is the exporter's problem and
        // must not cost us the Postgres-backed half, which is why it is guarded on its own.
        process.env.TELEMETRY_ENDPOINT = 'not a url';

        const { configureMonitoring } = await import('@/lib/observability/exporter');
        configureMonitoring();

        expect(startErrorGroups).toHaveBeenCalledOnce();
    });

    it('starts once, however many times it is called', async () => {
        delete process.env.TELEMETRY_ENDPOINT;

        const { configureMonitoring } = await import('@/lib/observability/exporter');
        configureMonitoring();
        configureMonitoring();

        expect(startWorkflows).toHaveBeenCalledOnce();
    });
});
