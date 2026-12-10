import { afterEach, expect, it, vi } from 'vitest';
import { createReadinessProbe } from '@/lib/observability/readiness';

afterEach(() => vi.useRealTimers());
it('coalesces parallel callers, caches failure and detects recovery after expiry', async () => {
    vi.useFakeTimers();
    const query = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const probe = createReadinessProbe(query);
    expect(await Promise.all(Array.from({ length: 40 }, probe))).toEqual(Array(40).fill(false));
    expect(await probe()).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await probe()).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
});

it('bounds the response to a stalled dependency and retains a single outstanding query', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const query = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const probe = createReadinessProbe(query);
    const first = probe();
    await vi.advanceTimersByTimeAsync(1500);
    expect(await first).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await probe()).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(1);
    const next = probe();
    await vi.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledTimes(2);
    release();
    expect(await next).toBe(true);
});
