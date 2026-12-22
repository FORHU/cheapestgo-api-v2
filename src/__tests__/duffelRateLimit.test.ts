import { afterEach, expect, it, vi } from 'vitest';
import { BACKGROUND_SEARCH_GAP_MS } from '@/lib/flights/searchBudget';

/**
 * Duffel's search limit is account-level, so a scheduled job and a traveller draw on one
 * allowance. Two rules follow, and this file is where they are pinned.
 *
 * 1. Background work backs off after a 429 and spaces itself out, because its whole purpose is
 *    to be finished eventually rather than now.
 * 2. A traveller is never held behind that cooldown. The window refills continuously, so
 *    refusing them locally turns a request that might have worked into one that certainly did
 *    not, and buys only the few hundred milliseconds of the 429 they would have got anyway.
 *
 * Rule 2 is the one that cost something. On 2026-12-18 a warmer fired 18 searches back to back
 * every half hour; four real searches were refused in the minute after it tripped the cooldown,
 * and the next request that actually reached Duffel came back with 94 offers.
 */

vi.mock('@/config', () => ({ config: { DUFFEL_ACCESS_TOKEN: 'duffel_test_fixture' } }));
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const request = {
    origin:        'JFK',
    destination:   'ICN',
    departureDate: '2027-01-12',
    adults:        1,
    children:      0,
    infants:       0,
    cabinClass:    'economy' as const,
};

/** A fresh module each time: the cooldown and the gate are module state by design. */
async function adapter(fetchImpl: ReturnType<typeof vi.fn>) {
    vi.resetModules();
    const mod = await import('@/lib/flights/duffel');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-19T00:00:00Z'));
    vi.stubGlobal('fetch', fetchImpl);
    return mod;
}

/** A fresh Response each call: a body can only be read once. */
const ok = () => new Response('{"data":{"offers":[]}}');

it.each<{ headers: Record<string, string>; wait: number }>([
    { headers: { 'retry-after': '10' },                        wait: 10_000 },
    { headers: { 'ratelimit-reset': '30' },                    wait: 30_000 },
    { headers: { 'ratelimit-reset': '2026-11-19T00:00:12Z' },  wait: 12_000 },
    { headers: {},                                             wait:  1_000 },
])('holds later background searches for $wait ms after a 429', async ({ headers, wait }) => {
    const outbound = vi.fn()
        .mockResolvedValueOnce(new Response('{}', { status: 429, headers }))
        .mockImplementation(async () => ok());
    const { searchDuffel } = await adapter(outbound);

    await expect(searchDuffel(request, 'background')).rejects.toMatchObject({ status: 429 });
    await expect(searchDuffel({ ...request, origin: 'LAX' }, 'background')).rejects.toMatchObject({ status: 429 });
    expect(outbound).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(wait - 1);
    await expect(searchDuffel(request, 'background')).rejects.toMatchObject({ status: 429 });
    vi.advanceTimersByTime(2);

    // Past the cooldown it is allowed again, though it still waits for its own spacing slot.
    const allowed = searchDuffel(request, 'background');
    await vi.advanceTimersByTimeAsync(BACKGROUND_SEARCH_GAP_MS);
    await expect(allowed).resolves.toEqual([]);
    expect(outbound).toHaveBeenCalledTimes(2);
});

it('never holds a traveller behind a cooldown a background job tripped', async () => {
    const outbound = vi.fn()
        .mockResolvedValueOnce(new Response('{}', { status: 429 }))
        .mockImplementation(async () => ok());
    const { searchDuffel } = await adapter(outbound);

    await expect(searchDuffel(request, 'background')).rejects.toMatchObject({ status: 429 });
    expect(outbound).toHaveBeenCalledTimes(1);

    // Same instant, cooldown wide open. The traveller still reaches Duffel, and gets flights.
    await expect(searchDuffel(request)).resolves.toEqual([]);
    expect(outbound).toHaveBeenCalledTimes(2);
});

it('spaces background searches, so a loop of them cannot burst', async () => {
    const outbound = vi.fn(async () => ok());
    const { searchDuffel } = await adapter(outbound);

    const runs = [
        searchDuffel(request, 'background'),
        searchDuffel({ ...request, origin: 'LAX' }, 'background'),
        searchDuffel({ ...request, origin: 'SFO' }, 'background'),
    ];

    await vi.advanceTimersByTimeAsync(0);
    expect(outbound).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BACKGROUND_SEARCH_GAP_MS);
    expect(outbound).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(BACKGROUND_SEARCH_GAP_MS);
    expect(outbound).toHaveBeenCalledTimes(3);

    await expect(Promise.all(runs)).resolves.toEqual([[], [], []]);
});

it('does not space travellers — they all go out at once', async () => {
    const outbound = vi.fn(async () => ok());
    const { searchDuffel } = await adapter(outbound);

    const runs = [
        searchDuffel(request),
        searchDuffel({ ...request, origin: 'LAX' }),
        searchDuffel({ ...request, origin: 'SFO' }),
    ];
    await vi.advanceTimersByTimeAsync(0);
    expect(outbound).toHaveBeenCalledTimes(3);
    await expect(Promise.all(runs)).resolves.toEqual([[], [], []]);
});
