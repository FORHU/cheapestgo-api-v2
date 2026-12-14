import { afterEach, expect, it, vi } from 'vitest';
import { searchDuffel } from '@/lib/flights/duffel';

vi.mock('@/config', () => ({ config: { DUFFEL_ACCESS_TOKEN: 'duffel_test_fixture' } }));
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('honours the provider retry window across searches, then admits a new search', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-19T00:00:00Z'));
    const outbound = vi
        .fn()
        .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'retry-after': '10' } }))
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
    vi.advanceTimersByTime(10_001);
    await expect(searchDuffel(request)).resolves.toEqual([]);
    expect(outbound).toHaveBeenCalledTimes(2);
});
