import { describe, it, expect, vi, afterEach } from 'vitest';

const cfg = vi.hoisted(() => ({ TRAVELPAYOUTS_API_TOKEN: 'tp-token' }));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import offers from './fixtures/aviasales-special-offers-mnl.json';
import { MAX_DEALS, dealOriginFor, fetchFlightDeals } from '@/lib/recommendations/flightDeals';

function answer(body: unknown, status = 200) {
    const fetchMock = vi.fn(async () => ({ ok: status === 200, status, json: async () => body }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

/** The URL the feed was asked at, and the request's headers. */
function sent(fetchMock: ReturnType<typeof answer>) {
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    return { url: new URL(String(url)), headers: (init.headers ?? {}) as Record<string, string> };
}

type Offer = (typeof offers.data)[number];
const withOffers = (list: unknown[], currency = 'usd') => ({ data: list, currency, success: true });

afterEach(() => vi.unstubAllGlobals());

describe('fetchFlightDeals', () => {
    it("turns the airlines' special offers into deals with a from price and the Aviasales link", async () => {
        answer(offers);
        const out = await fetchFlightDeals('MNL', 'USD', 'en');
        expect(out?.originName).toBe('Manila');
        expect(out?.deals[0]).toEqual({
            destination:     { iata: 'BKK', name: 'Bangkok' },
            airline:         { code: '5J', name: 'Cebu Pacific' },
            flightNumber:    '929',
            departAt:        '2026-12-31T19:20:00+08:00',
            durationMinutes: 215,
            price:           { amount: 80, currency: 'USD', basis: 'from' },
            url:             'https://www.aviasales.com/search/MNL3112BKK1?t=5J17985489001798576200000635MNLBKK_ff34&expected_price=80',
        });
        expect(out?.deals.map(d => d.destination.iata)).toEqual(['BKK', 'OSA', 'DOH']);
    });

    it("asks for the origin's offers in the currency, with the token in a header", async () => {
        const fetchMock = answer(offers);
        await fetchFlightDeals('MNL', 'USD', 'en');
        const { url, headers } = sent(fetchMock);
        expect(`${url.origin}${url.pathname}`).toBe('https://api.travelpayouts.com/aviasales/v3/get_special_offers');
        expect(Object.fromEntries(url.searchParams)).toEqual({ origin: 'MNL', currency: 'usd', locale: 'en' });
        expect(headers['X-Access-Token']).toBe('tp-token');
        expect(url.toString()).not.toContain('tp-token');
    });

    it('asks in Korean for a Korean page', async () => {
        const fetchMock = answer(withOffers([]));
        await fetchFlightDeals('SEL', 'KRW', 'ko');
        expect(sent(fetchMock).url.searchParams.get('locale')).toBe('ko');
    });

    // Asked in Japanese or Chinese, the feed leaves every place name empty.
    it.each(['ja', 'zh'] as const)('asks in English for a %s page', async (locale) => {
        const fetchMock = answer(withOffers([]));
        await fetchFlightDeals('MNL', 'USD', locale);
        expect(sent(fetchMock).url.searchParams.get('locale')).toBe('en');
    });

    it('names a place by its code when the feed leaves its name empty', async () => {
        answer(withOffers([{ ...offers.data[0], destination_name: '', origin_name: '' }]));
        const out = await fetchFlightDeals('MNL', 'USD', 'en');
        expect(out?.originName).toBeNull();
        expect(out?.deals[0].destination).toEqual({ iata: 'BKK', name: 'BKK' });
    });

    it('leaves out an offer in another shape and keeps the rest', async () => {
        const { link: _link, ...noLink } = offers.data[0];
        answer(withOffers([noLink, offers.data[1]]));
        const out = await fetchFlightDeals('MNL', 'USD', 'en');
        expect(out?.deals.map(d => d.destination.iata)).toEqual(['OSA']);
    });

    // The feed's own order is not by price.
    it('offers the cheapest first', async () => {
        answer(withOffers([offers.data[2], offers.data[0], offers.data[1]]));
        const out = await fetchFlightDeals('MNL', 'USD', 'en');
        expect(out?.deals.map(d => d.price.amount)).toEqual([80, 120, 263]);
    });

    it('offers at most MAX_DEALS deals', async () => {
        const many = Array.from({ length: MAX_DEALS + 3 }, (_, i): Offer => ({ ...offers.data[0], destination: `A${String(i).padStart(2, '0')}` }));
        answer(withOffers(many));
        expect((await fetchFlightDeals('MNL', 'USD', 'en'))?.deals).toHaveLength(MAX_DEALS);
    });

    // The Display Currency rule: a figure in another currency is never shown as if it were in this one.
    it('offers no deals when the feed answers in another currency', async () => {
        answer(withOffers(offers.data, 'rub'));
        expect((await fetchFlightDeals('MNL', 'USD', 'en'))?.deals).toEqual([]);
    });

    it.each([
        // an airport code the feed does not know comes back as a 400
        ['a non-200 answer', () => answer({ error: 'bad request: unknown location code `XXX`', data: null }, 400)],
        ['a body in another shape', () => answer({ prices: [] })],
        ['a network failure', () => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ETIMEDOUT'); }))],
    ])('answers null on %s', async (_label, arrange) => {
        arrange();
        expect(await fetchFlightDeals('MNL', 'USD', 'en')).toBeNull();
    });
});

describe('dealOriginFor', () => {
    it.each([
        ['PH', 'MNL'], ['ph', 'MNL'], ['KR', 'SEL'], ['ID', 'JKT'], ['MY', 'KUL'], ['AU', 'SYD'], ['SG', 'SIN'], ['JP', 'TYO'],
    ])("starts a visitor in %s at %s, their country's main city", (country, iata) => {
        expect(dealOriginFor(country)).toBe(iata);
    });

    // Most of CheapestGo's visitors are in the Philippines.
    it.each([['XX'], ['US'], [undefined]])('starts a visitor in %s at Manila', (country) => {
        expect(dealOriginFor(country)).toBe('MNL');
    });
});
