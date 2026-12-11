import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    TRAVELPAYOUTS_API_TOKEN: 'tp-token' as string | undefined,
    TRAVELPAYOUTS_MARKER: '123456',
    TRAVELPAYOUTS_TRS: '100000',
    TRAVELPAYOUTS_PROGRAMS: undefined as string | undefined,
}));
const m = vi.hoisted(() => ({ feed: vi.fn(), links: vi.fn(), cacheGet: vi.fn(), cacheSet: vi.fn() }));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/recommendations/cache', () => ({ cacheGetJson: m.cacheGet, cacheSetJson: m.cacheSet, sha256: (s: string) => s }));
vi.mock('@/lib/recommendations/affiliate', () => ({ toAffiliateLinks: m.links }));
vi.mock('@/lib/recommendations/flightDeals', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/recommendations/flightDeals')>()),
    fetchFlightDeals: m.feed,
}));

import { FLIGHT_DEALS_CACHE_TTL_SECONDS, flightDeals } from '@/services/flightDeals.service';
import { FlightDealsQuery } from '@/lib/recommendations/types';
import type { FlightDeal } from '@/lib/recommendations/flightDeals';

const deal = (iata: string, departAt: string): FlightDeal => ({
    destination: { iata, name: iata }, airline: { code: '5J', name: 'Cebu Pacific' }, flightNumber: '929',
    departAt, durationMinutes: 215, price: { amount: 80, currency: 'USD', basis: 'from' },
    url: `https://www.aviasales.com/search/MNL3112${iata}1`,
});
const BKK = deal('BKK', '2026-12-31T19:20:00+08:00');
const OSA = deal('OSA', '2027-01-19T02:40:00+08:00');
/** What the Links API mock turns a partner URL into. */
const converted = (url: string) => `https://tpo.li/${url.slice(-9)}`;
const convertAll = () => m.links.mockImplementation(async (urls: string[]) => new Map(urls.map(u => [u, converted(u)])));

const query = (q: Record<string, string> = {}) => FlightDealsQuery.parse({ currency: 'usd', ...q });

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-11T00:00:00Z'));
    cfg.TRAVELPAYOUTS_PROGRAMS = undefined;
    cfg.TRAVELPAYOUTS_API_TOKEN = 'tp-token';
    m.feed.mockReset().mockResolvedValue({ originName: 'Manila', deals: [BKK, OSA] });
    m.links.mockReset();
    convertAll();
    m.cacheGet.mockReset().mockResolvedValue(null);
    m.cacheSet.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

describe('flightDeals', () => {
    it("gives the city's deals with their Aviasales links converted under the landing page's sub id", async () => {
        const out = await flightDeals(query({ origin: 'mnl' }));
        expect(m.feed).toHaveBeenCalledWith('MNL', 'USD', 'en');
        expect(m.links).toHaveBeenCalledWith([BKK.url, OSA.url], 'grok_landing');
        expect(out).toEqual({
            origin: { iata: 'MNL', name: 'Manila' },
            deals: [{ ...BKK, url: converted(BKK.url) }, { ...OSA, url: converted(OSA.url) }],
        });
    });

    it("starts from the visitor's country's main city when the page names none", async () => {
        await flightDeals(query({ locale: 'ko', currency: 'krw' }), 'KR');
        expect(m.feed).toHaveBeenCalledWith('SEL', 'KRW', 'ko');
    });

    it('starts from Manila for a visitor whose country is unknown', async () => {
        await flightDeals(query());
        expect(m.feed).toHaveBeenCalledWith('MNL', 'USD', 'en');
    });

    it('leaves out a deal whose link did not convert', async () => {
        m.links.mockResolvedValue(new Map([[OSA.url, converted(OSA.url)]]));
        const out = await flightDeals(query());
        expect(out.deals.map(d => d.destination.iata)).toEqual(['OSA']);
    });

    it('keeps the answer an hour, by city, currency and the language the feed is asked in', async () => {
        await flightDeals(query({ origin: 'MNL', locale: 'ja' }));
        expect(m.cacheSet).toHaveBeenCalledWith(
            'tp:deals:v1:MNL:USD:en',
            { originName: 'Manila', deals: [{ ...BKK, url: converted(BKK.url) }, { ...OSA, url: converted(OSA.url) }] },
            FLIGHT_DEALS_CACHE_TTL_SECONDS,
        );
        expect(FLIGHT_DEALS_CACHE_TTL_SECONDS).toBe(60 * 60);
    });

    it('answers from the cache without asking the feed', async () => {
        m.cacheGet.mockResolvedValue({ originName: 'Manila', deals: [BKK] });
        const out = await flightDeals(query({ origin: 'MNL' }));
        expect(m.cacheGet).toHaveBeenCalledWith('tp:deals:v1:MNL:USD:en');
        expect(m.feed).not.toHaveBeenCalled();
        expect(out.deals).toEqual([BKK]);
    });

    it('leaves out a deal whose flight has already left, cached or not', async () => {
        const gone = deal('DOH', '2026-12-10T05:45:00+08:00');
        m.cacheGet.mockResolvedValue({ originName: 'Manila', deals: [gone, BKK] });
        expect((await flightDeals(query())).deals.map(d => d.destination.iata)).toEqual(['BKK']);
    });

    it('does not keep a failed answer, so the next visitor asks again', async () => {
        m.feed.mockResolvedValue(null);
        const out = await flightDeals(query({ origin: 'MNL' }));
        expect(out).toEqual({ origin: { iata: 'MNL', name: null }, deals: [] });
        expect(m.cacheSet).not.toHaveBeenCalled();
    });

    // The Links API was down: an hour of no deals would be the price of keeping it.
    it('does not keep an answer when none of its links converted', async () => {
        m.links.mockResolvedValue(new Map());
        expect((await flightDeals(query())).deals).toEqual([]);
        expect(m.cacheSet).not.toHaveBeenCalled();
    });

    it.each([
        ['Travelpayouts is not configured', () => { cfg.TRAVELPAYOUTS_API_TOKEN = undefined; }],
        ['the account has not joined Aviasales', () => { cfg.TRAVELPAYOUTS_PROGRAMS = 'Klook'; }],
    ])('gives no deals, without asking, when %s', async (_label, arrange) => {
        arrange();
        expect(await flightDeals(query())).toEqual({ origin: null, deals: [] });
        expect(m.feed).not.toHaveBeenCalled();
        expect(m.cacheGet).not.toHaveBeenCalled();
    });
});
