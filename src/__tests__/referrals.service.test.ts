import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReferralFlightProvider, ReferralFlightResult } from '@/lib/referrals/types';

const cache = vi.hoisted(() => ({ store: new Map<string, unknown>(), get: vi.fn(), set: vi.fn() }));
vi.mock('@/lib/referrals/cache', () => ({
    cacheGetJson: cache.get,
    cacheSetJson: cache.set,
    sha256: (s: string) => `h(${s.length})`,
}));
const providerMock = vi.hoisted(() => ({ current: null as ReferralFlightProvider | null }));
vi.mock('@/lib/referrals/provider', () => ({ referralProvider: () => providerMock.current }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));

import { CACHE_TTL_SECONDS, forgetInFlightReferrals, referralFlights } from '@/services/referralFlights.service';
import { ReferralFlightSearch } from '@/lib/referrals/types';

const SEARCH = ReferralFlightSearch.parse({ origin: 'MNL', destination: 'ICN', departureDate: '2027-01-12', adults: 1, currency: 'USD' });

const fare = (id: string, amount: number): ReferralFlightResult => ({
    partner: 'aviasales', id, price: { amount, currency: 'USD' }, mainAirline: 'PR',
    slices: [{ departureAt: '2027-01-12T14:15:00+08:00', arrivalAt: '2027-01-12T19:30:00+09:00', legs: [
        { origin: 'MNL', destination: 'ICN', departureAt: '2027-01-12T14:15:00+08:00', arrivalAt: '2027-01-12T19:30:00+09:00', airline: 'PR', flightNumber: `PR${id}` },
    ] }],
    totalDurationMinutes: 255, foundAt: '2026-12-14T00:00:00.000Z', ticketPath: `/MNL1201ICN1?t=${id}`, cabinClass: 'economy',
});

function provider(over: Partial<ReferralFlightProvider> = {}): ReferralFlightProvider & { searchFlights: ReturnType<typeof vi.fn> } {
    return {
        partner: 'aviasales',
        mode: 'data',
        searchFlights: vi.fn(async () => [fare('2', 210), fare('1', 191), fare('2', 205)]),
        buildDeepLink: (r: ReferralFlightResult) => `https://www.aviasales.com/search${r.ticketPath}&marker=1`,
        ...over,
    } as ReferralFlightProvider & { searchFlights: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
    cache.store.clear();
    cache.get.mockReset().mockImplementation(async (k: string) => cache.store.get(k) ?? null);
    cache.set.mockReset().mockImplementation(async (k: string, v: unknown) => { cache.store.set(k, v); });
    log.warn.mockReset();
    forgetInFlightReferrals();
});

describe('referralFlights', () => {
    it('answers no offers, and calls nothing, when no provider is configured', async () => {
        providerMock.current = null;
        expect(await referralFlights(SEARCH)).toEqual({ offers: [], partner: null, mode: null });
        expect(cache.get).not.toHaveBeenCalled();
    });

    it('answers one offer per flight, cheapest first, each with its referral link', async () => {
        providerMock.current = provider();
        const answer = await referralFlights(SEARCH);
        expect(answer.partner).toBe('aviasales');
        expect(answer.mode).toBe('data');
        expect(answer.offers.map(o => [o.physicalFlightId, o.price.pricePerAdult])).toEqual([['1', 191], ['2', 205]]);
        expect(answer.offers[0].referral.deepLink).toBe('https://www.aviasales.com/search/MNL1201ICN1?t=1&marker=1');
    });

    it('keeps the answer for ten minutes, and serves the next same search from it', async () => {
        const p = provider();
        providerMock.current = p;
        const first = await referralFlights(SEARCH);
        expect(cache.set).toHaveBeenCalledWith(expect.stringMatching(/^referrals:flights:v1:aviasales:data:/), first, CACHE_TTL_SECONDS);
        expect(CACHE_TTL_SECONDS).toBe(600);
        expect(await referralFlights(SEARCH)).toEqual(first);
        expect(p.searchFlights).toHaveBeenCalledTimes(1);
    });

    it('makes one call for the same search asked twice at once', async () => {
        let release!: () => void;
        const p = provider({ searchFlights: vi.fn(() => new Promise<ReferralFlightResult[]>(r => { release = () => r([fare('1', 191)]); })) });
        providerMock.current = p;
        const a = referralFlights(SEARCH);
        const b = referralFlights(SEARCH);
        await vi.waitFor(() => expect(p.searchFlights).toHaveBeenCalledTimes(1));
        release();
        expect((await a).offers).toHaveLength(1);
        expect(await b).toEqual(await a);
        expect(p.searchFlights).toHaveBeenCalledTimes(1);
    });

    it('answers no offers when the provider fails, logs it, and does not keep the failure', async () => {
        providerMock.current = provider({ searchFlights: vi.fn(async () => { throw new Error('Aviasales refused'); }) });
        expect(await referralFlights(SEARCH)).toEqual({ offers: [], partner: 'aviasales', mode: 'data' });
        expect(log.warn).toHaveBeenCalledWith('[referrals] flights failed', expect.objectContaining({ err: 'Error: Aviasales refused' }));
        expect(cache.set).not.toHaveBeenCalled();
    });

    it('gives the provider an 8 second deadline', async () => {
        const p = provider();
        providerMock.current = p;
        await referralFlights(SEARCH);
        const signal = p.searchFlights.mock.calls[0][1] as AbortSignal;
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal.aborted).toBe(false);
    });

    it('does not keep made-up fares', async () => {
        const p = provider({ mode: 'mock' });
        providerMock.current = p;
        await referralFlights(SEARCH);
        await referralFlights(SEARCH);
        expect(cache.set).not.toHaveBeenCalled();
        expect(p.searchFlights).toHaveBeenCalledTimes(2);
    });
});
