import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Lounge, LoungeProvider } from '@/lib/lounges/types';

const cache = vi.hoisted(() => ({ store: new Map<string, unknown>(), get: vi.fn(), set: vi.fn() }));
vi.mock('@/lib/referrals/cache', () => ({ cacheGetJson: cache.get, cacheSetJson: cache.set, sha256: (s: string) => s }));
const providerMock = vi.hoisted(() => ({ current: null as LoungeProvider | null }));
vi.mock('@/lib/lounges/provider', () => ({ loungeProvider: () => providerMock.current }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));
const fetchLog = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/lib/lounges/fetchLog', () => ({ recordFetch: fetchLog.record }));

import { CACHE_TTL_SECONDS, airportLounges, forgetInFlightLounges } from '@/services/lounges.service';
import { LoungeSearch } from '@/lib/lounges/types';

const search = (airports: string[]) => LoungeSearch.parse({ airports });

const lounge = (airport: string, id: string, amount: number | null): Lounge => ({
    id,
    name: `Lounge ${id}`,
    kind: 'lounge',
    terminal: 'Terminal 1',
    location: null,
    image: null,
    price: amount === null ? null : { amount, currency: 'USD' },
    serves: null,
    access: 'departures',
    url: `https://www.loungepair.com/at/${airport}/lounge-${id}/`,
});

/** What a provider answers: these offers, none dropped. */
const offers = (...lounges: Lounge[]) => ({ lounges, dropped: [] });

type FakeProvider = LoungeProvider & { airportLounges: ReturnType<typeof vi.fn> };

/** A live provider: Manila has two lounges, dearest first; everywhere else none. */
function provider(over: Partial<LoungeProvider> = {}): FakeProvider {
    return {
        partner: 'loungepair',
        mode: 'live',
        airportLounges: vi.fn(async (airport: string) => (airport === 'MNL' ? offers(lounge('MNL', 'b', 42), lounge('MNL', 'a', 30)) : offers())),
        ...over,
    } as FakeProvider;
}

beforeEach(() => {
    cache.store.clear();
    cache.get.mockReset().mockImplementation(async (k: string) => cache.store.get(k) ?? null);
    cache.set.mockReset().mockImplementation(async (k: string, v: unknown) => { cache.store.set(k, v); });
    log.warn.mockReset();
    log.info.mockReset();
    fetchLog.record.mockReset();
    forgetInFlightLounges();
});

describe('airportLounges', () => {
    it('answers no airports, and touches nothing, when no provider is configured', async () => {
        providerMock.current = null;
        expect(await airportLounges(search(['MNL']))).toEqual({ airports: [], arrivals: [], partner: null, mode: null });
        expect(cache.get).not.toHaveBeenCalled();
    });

    it('answers every airport asked, in order, with its city, its LoungePair page and its lounges cheapest first', async () => {
        providerMock.current = provider();
        expect(await airportLounges(search(['MNL', 'ICN']))).toEqual({
            partner: 'loungepair',
            mode: 'live',
            airports: [
                { airport: 'MNL', city: 'Manila', airportUrl: 'https://www.loungepair.com/at/MNL/', lounges: [lounge('MNL', 'a', 30), lounge('MNL', 'b', 42)] },
                { airport: 'ICN', city: 'Seoul', airportUrl: 'https://www.loungepair.com/at/ICN/', lounges: [] },
            ],
            arrivals: [],
        });
    });

    it('never asks about an airport not on our list: codes are not guessed at with our token', async () => {
        const p = provider();
        providerMock.current = p;
        expect((await airportLounges(search(['ZZZ', 'MNL']))).airports.map(a => [a.airport, a.city, a.lounges.length]))
            .toEqual([['ZZZ', null, 0], ['MNL', 'Manila', 2]]);
        expect(p.airportLounges).toHaveBeenCalledTimes(1);
        expect(p.airportLounges).toHaveBeenCalledWith('MNL', expect.any(AbortSignal));
    });

    it.each([
        ['an international trip', { origin: 'MNL', destination: 'ICN' }, ['either', 'abroad']],
        ['a domestic trip', { origin: 'MNL', destination: 'CEB' }, ['either', 'home']],
        ['a trip to an airport not on our list', { origin: 'MNL', destination: 'ZZZ' }, ['either', 'home', 'abroad']],
        ['a trip not said', undefined, ['either', 'home', 'abroad']],
    ])('leaves out the lounges %s cannot reach', async (_label, route, kept) => {
        providerMock.current = provider({
            airportLounges: vi.fn(async () => offers(
                lounge('MNL', 'either', 10),
                { ...lounge('MNL', 'home', 20), serves: 'domestic' as const },
                { ...lounge('MNL', 'abroad', 30), serves: 'international' as const },
            )),
        });
        const answer = await airportLounges(LoungeSearch.parse({ airports: ['MNL'], route }));
        expect(answer.airports[0].lounges.map(l => l.id)).toEqual(kept);
        // Kept whole: the next traveller's trip may be the other kind.
        expect(cache.store.get('lounges:v2:loungepair:live:MNL')).toHaveLength(3);
    });

    it("keeps an answer ten minutes: with the browser's four, inside the 15 LoungePair allows", () => {
        expect(CACHE_TTL_SECONDS).toBe(600);
    });

    it("cleans the provider's lounges: one that opens elsewhere never reaches the page", async () => {
        providerMock.current = provider({ airportLounges: vi.fn(async () => offers({ ...lounge('MNL', 'x', 10), url: 'https://evil.example/' })) });
        expect((await airportLounges(search(['MNL']))).airports[0].lounges).toEqual([]);
    });

    it('gives the provider a deadline', async () => {
        const p = provider();
        providerMock.current = p;
        await airportLounges(search(['MNL']));
        expect(p.airportLounges).toHaveBeenCalledWith('MNL', expect.any(AbortSignal));
    });

    it('keeps each airport, one with no lounges too, and does not ask again', async () => {
        const p = provider();
        providerMock.current = p;
        await airportLounges(search(['MNL', 'ICN']));
        expect(cache.set).toHaveBeenCalledWith('lounges:v2:loungepair:live:MNL', expect.any(Array), CACHE_TTL_SECONDS);
        expect(cache.set).toHaveBeenCalledWith('lounges:v2:loungepair:live:ICN', [], CACHE_TTL_SECONDS);
        await airportLounges(search(['MNL', 'ICN']));
        expect(p.airportLounges).toHaveBeenCalledTimes(2);
    });

    it('asks once for an airport asked twice at the same time', async () => {
        const p = provider();
        providerMock.current = p;
        await Promise.all([airportLounges(search(['MNL'])), airportLounges(search(['MNL']))]);
        expect(p.airportLounges).toHaveBeenCalledTimes(1);
    });

    it('gives a failing airport no lounges, logs it, keeps nothing, and still answers the others', async () => {
        providerMock.current = provider({
            airportLounges: vi.fn(async (airport: string) => {
                if (airport === 'ICN') throw new Error('boom');
                return offers(lounge('MNL', 'a', 30));
            }),
        });
        const answer = await airportLounges(search(['MNL', 'ICN']));
        expect(answer.airports.map(a => [a.airport, a.lounges.length])).toEqual([['MNL', 1], ['ICN', 0]]);
        expect(log.warn).toHaveBeenCalledWith('[lounges] airport failed', expect.objectContaining({ airport: 'ICN' }));
        expect(cache.store.has('lounges:v2:loungepair:live:ICN')).toBe(false);
    });

    it('never keeps made-up lounges: a change to them shows on the next search', async () => {
        providerMock.current = provider({ mode: 'mock' });
        await airportLounges(search(['MNL']));
        expect(cache.get).not.toHaveBeenCalled();
        expect(cache.set).not.toHaveBeenCalled();
    });

    it('answers the airports the trip lands at apart, with what serves arrivals, and asks once for an airport in both', async () => {
        const p = provider({
            airportLounges: vi.fn(async () => offers(
                { ...lounge('ICN', 'out', 10), access: 'departures' as const },
                { ...lounge('ICN', 'in', 20), access: 'arrivals' as const },
                { ...lounge('ICN', 'either', 30), access: 'both' as const },
            )),
        });
        providerMock.current = p;
        const answer = await airportLounges(LoungeSearch.parse({ airports: ['ICN'], arrivals: ['ICN'] }));
        expect(answer.airports.map(a => [a.airport, a.lounges.map(l => l.id)])).toEqual([['ICN', ['out', 'either']]]);
        expect(answer.arrivals.map(a => [a.airport, a.city, a.lounges.map(l => l.id)])).toEqual([['ICN', 'Seoul', ['in', 'either']]]);
        expect(p.airportLounges).toHaveBeenCalledTimes(1);
    });

    it('leaves out the arrival lounges the other kind of flight lands at', async () => {
        providerMock.current = provider({
            airportLounges: vi.fn(async () => offers(
                { ...lounge('ICN', 'abroad', 10), access: 'arrivals' as const, serves: 'international' as const },
                { ...lounge('ICN', 'home', 20), access: 'arrivals' as const, serves: 'domestic' as const },
            )),
        });
        const answer = await airportLounges(LoungeSearch.parse({
            airports: ['MNL'], arrivals: ['ICN'], route: { origin: 'MNL', destination: 'ICN' },
        }));
        expect(answer.arrivals[0].lounges.map(l => l.id)).toEqual(['abroad']);
    });

    it('never asks about a landing airport not on our list', async () => {
        const p = provider();
        providerMock.current = p;
        const answer = await airportLounges(LoungeSearch.parse({ airports: ['MNL'], arrivals: ['ZZZ'] }));
        expect(answer.arrivals).toEqual([{ airport: 'ZZZ', city: null, airportUrl: 'https://www.loungepair.com/at/ZZZ/', lounges: [] }]);
        expect(p.airportLounges).toHaveBeenCalledTimes(1);
    });

    it('logs each lounge it fetched and each offer dropped, by name, then the airport', async () => {
        providerMock.current = provider({
            airportLounges: vi.fn(async () => ({
                lounges: [lounge('MNL', 'a', 30), { ...lounge('MNL', 'x', 10), url: 'https://evil.example/' }],
                dropped: [{ id: 'p', name: 'Parking', reason: 'unknown_kind' as const, detail: 'PARKING' }],
            })),
        });
        await airportLounges(search(['MNL']));
        const base = { partner: 'loungepair', mode: 'live', airport: 'MNL' };
        expect(log.info.mock.calls).toEqual([
            ['[lounges] fetched', { ...base, id: 'a', name: 'Lounge a', kind: 'lounge', terminal: 'Terminal 1', price: 'USD 30' }],
            ['[lounges] airport answered', { ...base, lounges: 1, dropped: 2, ms: expect.any(Number) }],
        ]);
        expect(log.warn.mock.calls).toEqual([
            ['[lounges] dropped', { ...base, id: 'p', name: 'Parking', reason: 'unknown_kind', detail: 'PARKING' }],
            ['[lounges] dropped', { ...base, id: 'x', name: 'Lounge x', reason: 'bad_link', detail: 'evil.example' }],
        ]);
    });

    it('records the fetch for the back office: what was kept and what was dropped', async () => {
        providerMock.current = provider({
            airportLounges: vi.fn(async () => offers(lounge('MNL', 'a', 30), { ...lounge('MNL', 'x', 10), url: 'https://evil.example/' })),
        });
        await airportLounges(search(['MNL']));
        expect(fetchLog.record).toHaveBeenCalledTimes(1);
        expect(fetchLog.record).toHaveBeenCalledWith({
            at: expect.any(String),
            airport: 'MNL',
            city: 'Manila',
            partner: 'loungepair',
            mode: 'live',
            outcome: 'answered',
            ms: expect.any(Number),
            error: null,
            lounges: [{ id: 'a', name: 'Lounge a', kind: 'lounge', terminal: 'Terminal 1', price: { amount: 30, currency: 'USD' } }],
            dropped: [{ id: 'x', name: 'Lounge x', reason: 'bad_link', detail: 'evil.example' }],
        });
    });

    it('records a failed fetch, with the error', async () => {
        providerMock.current = provider({ airportLounges: vi.fn(async () => { throw new Error('boom'); }) });
        await airportLounges(search(['ICN']));
        expect(fetchLog.record).toHaveBeenCalledWith(expect.objectContaining({
            airport: 'ICN', city: 'Seoul', outcome: 'failed', error: 'Error: boom', lounges: [], dropped: [],
        }));
    });

    it('records nothing for an airport answered from the cache: nothing was fetched', async () => {
        providerMock.current = provider();
        await airportLounges(search(['MNL']));
        fetchLog.record.mockClear();
        log.info.mockClear();
        await airportLounges(search(['MNL']));
        expect(fetchLog.record).not.toHaveBeenCalled();
        expect(log.info).not.toHaveBeenCalled();
    });

    it('records made-up fetches too, which are never cached', async () => {
        providerMock.current = provider({ mode: 'mock' });
        await airportLounges(search(['MNL']));
        await airportLounges(search(['MNL']));
        expect(fetchLog.record).toHaveBeenCalledTimes(2);
        expect(fetchLog.record).toHaveBeenCalledWith(expect.objectContaining({ mode: 'mock' }));
    });
});
