import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/config', () => ({ config: { DUFFEL_ACCESS_TOKEN: 'duffel_test_fixture' } }));
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it.each<{ headers: Record<string,string>; wait: number }>([
    { headers: { 'retry-after': '10' }, wait: 10_000 },
    { headers: { 'ratelimit-reset': '30' }, wait: 30_000 },
    { headers: { 'ratelimit-reset': '2026-11-19T00:00:12Z' }, wait: 12_000 },
    { headers: {}, wait: 1_000 },
])('holds later searches for $wait ms after a 429', async ({ headers, wait }) => {
    vi.resetModules();
    const { searchDuffel } = await import('@/lib/flights/duffel');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-19T00:00:00Z'));
    const outbound = vi
        .fn()
        .mockResolvedValueOnce(new Response('{}', { status: 429, headers }))
        .mockResolvedValue(new Response('{"data":{"offers":[]}}'));
    vi.stubGlobal('fetch', outbound);
    const request = {
        origin: 'JFK',
        destination: 'ICN',
        departureDate: '2027-01-12',
        adults: 1,
        children: 0,
        infants: 0,
        cabinClass: 'economy' as const,
    };
    await expect(searchDuffel(request)).rejects.toMatchObject({ status: 429 });
    await expect(searchDuffel({ ...request, origin: 'LAX' })).rejects.toMatchObject({ status: 429 });
    expect(outbound).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(wait - 1);
    await expect(searchDuffel(request)).rejects.toMatchObject({ status: 429 });
    vi.advanceTimersByTime(2);
    await expect(searchDuffel(request)).resolves.toEqual([]);
    expect(outbound).toHaveBeenCalledTimes(2);
});
