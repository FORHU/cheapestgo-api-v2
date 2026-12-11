import { describe, it, expect, vi, beforeEach } from 'vitest';

const CAMREF = '1100lTest';

const cfg = vi.hoisted(() => ({
    TRAVELPAYOUTS_API_TOKEN: 'tp-token' as string | undefined,
    TRAVELPAYOUTS_MARKER: '123456',
    TRAVELPAYOUTS_TRS: '100000',
    TRAVELPAYOUTS_PROGRAMS: undefined as string | undefined,
    TRAVELOKA_CAMREF: undefined as string | undefined,
    TRAVELOKA_INDONESIA_CAMREF: '1100lTest' as string | undefined,
    TRAVELOKA_MALAYSIA_CAMREF: undefined as string | undefined,
    TRAVELOKA_KOREA_CAMREF: undefined as string | undefined,
    TRAVELOKA_AUSTRALIA_CAMREF: undefined as string | undefined,
    TRAVELOKA_HOTEL_GEOS: new Map<string, string>(),
    RECOMMENDATION_DEALS: [] as unknown[],
    TRAVELOKA_BANNERS: [] as unknown[],
}));
const m = vi.hoisted(() => ({ aviasales: vi.fn(), links: vi.fn() }));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/recommendations/cache', () => ({ cacheGetJson: vi.fn(), cacheSetJson: vi.fn(), sha256: (s: string) => s }));
vi.mock('@/lib/recommendations/candidates/aviasales', () => ({ aviasalesCandidates: m.aviasales }));
vi.mock('@/lib/recommendations/affiliate', () => ({ toAffiliateLinks: m.links }));

import { compareOffers } from '@/services/priceComparison.service';
import { CompareRequest, type CandidateDraft } from '@/lib/recommendations/types';

const AVIASALES_URL = 'https://www.aviasales.com/search/MNL1001SEL17011';
const AVIASALES_FARE: CandidateDraft = {
    kind: 'flight', source: 'partner', network: 'travelpayouts', title: '5J MNL → SEL', brand: 'Aviasales',
    facts: { stops: 0 }, price: { amount: 182, currency: 'USD', basis: 'from' },
    target: { type: 'external', url: AVIASALES_URL },
};
/** What the Links API mock turns a partner URL into. */
const converted = (url: string) => `https://tp.media/r?u=${encodeURIComponent(url)}`;

const flightSearch = () => CompareRequest.parse({
    surface: 'flight_search',
    trip: {
        destination: { city: 'Seoul', iata: 'SEL' }, origin: { iata: 'MNL' },
        departDate: '2027-01-10', adults: 2, currency: 'USD', locale: 'en',
    },
    ownResults: { flights: [
        { offerId: 'o-dear', carrier: 'Dear Air', total: 900, stops: 0, durationMinutes: 250, departAt: '2027-01-10T08:00:00' },
        { offerId: 'o-cheap', carrier: 'Cheap Air', total: 600, stops: 1, durationMinutes: 400, departAt: '2027-01-10T06:00:00' },
    ] },
});
const hotelSearch = () => CompareRequest.parse({
    surface: 'hotel_search',
    trip: {
        destination: { city: 'Seoul', countryCode: 'KR' }, checkIn: '2027-01-10', checkOut: '2027-01-17',
        adults: 2, currency: 'USD', locale: 'en',
    },
    ownResults: { hotels: [
        { id: 'h-dear', name: 'Dear Hotel', nightlyRate: 140 },
        { id: 'h-cheap', name: 'Cheap Hotel', nightlyRate: 60 },
    ] },
});
/** A pick as its brand for partners, by title for CheapestGo's own. */
const label = (p: { source: string; brand: string | null; title: string }) => (p.source === 'partner' ? p.brand : p.title);
const urlOf = (p: { target: { type: string; url?: string } }) => p.target.url;

beforeEach(() => {
    vi.clearAllMocks();
    cfg.TRAVELPAYOUTS_API_TOKEN = 'tp-token';
    cfg.TRAVELOKA_INDONESIA_CAMREF = CAMREF;
    cfg.RECOMMENDATION_DEALS = [];
    m.aviasales.mockResolvedValue([AVIASALES_FARE]);
    m.links.mockImplementation(async (urls: string[]) => new Map(urls.map(u => [u, converted(u)])));
});

describe('compareOffers', () => {
    it("ranks a flight search's priced offers, and offers the unpriced partners as links", async () => {
        const res = await compareOffers(flightSearch(), 'ID');

        expect(res.kind).toBe('flight');
        expect(res.market.country).toBe('ID');
        // Aviasales 182 each, against our cheapest: 600 for two, 300 each
        expect(res.offers.map(label)).toEqual(['Aviasales', 'Cheap Air']);
        expect(res.offers.map(o => o.rankPrice)).toEqual([
            { amount: 182, currency: 'USD', per: 'traveller' },
            { amount: 300, currency: 'USD', per: 'traveller' },
        ]);
        expect(urlOf(res.offers[0])).toBe(converted(AVIASALES_URL));
        expect(res.offers[1]).toMatchObject({
            source: 'cheapestgo', sponsored: false,
            price: { amount: 600, currency: 'USD', basis: 'total' },
            target: { type: 'flight_offer', offerId: 'o-cheap' },
        });

        expect(res.compare.map(label)).toEqual(['Traveloka', 'Trip.com']);
        expect(res.compare.every(p => p.sponsored && p.price === null)).toBe(true);
        expect(urlOf(res.compare[0])).toMatch(/^https:\/\/prf\.hn\/click\/camref:1100lTest\//);
        expect(urlOf(res.compare[1])).toMatch(/^https:\/\/tp\.media\/r\?u=https%3A%2F%2Fwww\.trip\.com%2F/);
    });

    // Exact return dates are rarely cached, so a round trip seldom has an Aviasales fare.
    it('links to an Aviasales search when Aviasales has no fare for the dates', async () => {
        m.aviasales.mockResolvedValue([]);
        const res = await compareOffers(flightSearch(), 'ID');
        expect(res.offers.map(label)).toEqual(['Cheap Air']);
        expect(res.compare.map(label)).toEqual(['Traveloka', 'Trip.com', 'Aviasales']);
        expect(urlOf(res.compare[2])).toBe(converted('https://www.aviasales.com/search/MNL1001SEL2'));
    });

    it('converts every Travelpayouts link in one call, under the page sub id', async () => {
        await compareOffers(flightSearch(), 'ID');
        expect(m.links).toHaveBeenCalledTimes(1);
        const [urls, subId] = m.links.mock.calls[0];
        expect(subId).toBe('grok_flight_search');
        expect(urls).toEqual(expect.arrayContaining([AVIASALES_URL, expect.stringMatching(/^https:\/\/www\.trip\.com\//)]));
    });

    it('drops a Travelpayouts offer or link that did not convert', async () => {
        m.links.mockResolvedValue(new Map());
        const res = await compareOffers(flightSearch(), 'ID');
        expect(res.offers.map(label)).toEqual(['Cheap Air']);
        expect(res.compare.map(label)).toEqual(['Traveloka']);
    });

    it("compares a hotel search: our cheapest stay, and the partners' links", async () => {
        m.aviasales.mockResolvedValue([]);
        const res = await compareOffers(hotelSearch(), 'ID');
        expect(res.kind).toBe('hotel');
        expect(res.offers.map(label)).toEqual(['Cheap Hotel']);
        expect(res.offers[0].rankPrice).toEqual({ amount: 60, currency: 'USD', per: 'night' });
        expect(res.compare.map(label)).toEqual(['Traveloka', 'Klook', 'Booking.com']);
        expect(urlOf(res.compare[1])).toBe(converted(
            'https://www.klook.com/hotels/searchresult/?city_id=13&stype=city&svalue=13'
            + '&check_in=2027-01-10&check_out=2027-01-17&room_num=1&adult_num=2&child_num=0',
        ));
    });

    it('leaves Traveloka out for a visitor without a Traveloka campaign', async () => {
        const res = await compareOffers(flightSearch(), 'US');
        expect(res.compare.map(label)).toEqual(['Trip.com']);
    });

    it('answers nothing, and asks no partner, while nothing is configured', async () => {
        cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        const res = await compareOffers(flightSearch(), 'ID');
        expect(res).toMatchObject({ kind: 'flight', offers: [], compare: [] });
        expect(m.aviasales).not.toHaveBeenCalled();
        expect(m.links).not.toHaveBeenCalled();
    });
});
