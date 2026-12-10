import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    TRAVELOKA_HOTEL_GEOS: new Map<string, string>(),
    TRAVELPAYOUTS_API_TOKEN: undefined as string | undefined,
    TRAVELPAYOUTS_MARKER: undefined as string | undefined,
    TRAVELPAYOUTS_TRS: undefined as string | undefined,
    TRAVELPAYOUTS_PROGRAMS: undefined as string | undefined,
}));
vi.mock('@/config', () => ({ config: cfg }));

import { partnerCandidates } from '@/lib/recommendations/candidates/partners';
import { PARTNER_CATALOGUE, type LinkContext, type PartnerEntry } from '@/lib/recommendations/partnerCatalogue';
import { RecommendationsRequest } from '@/lib/recommendations/types';

const CAMREF = '1100lTest';
const TRAVELOKA = 'https://www.traveloka.com/en-id';
/** A visitor in Indonesia: the request's link context, as the service builds it. */
const ID_CTX: LinkContext = { traveloka: { market: 'ID', site: TRAVELOKA, camref: CAMREF } };
const SEOUL_GEO = '7654321';

/** A stay with no flight: no origin airport, no flight dates. */
const stay = (extra: Record<string, unknown> = {}) => RecommendationsRequest.parse({
    surface: 'property',
    trip: {
        destination: { city: 'Seoul' }, checkIn: '2027-01-10', checkOut: '2027-01-17',
        adults: 2, children: 1, currency: 'KRW', locale: 'ko',
    },
    ...extra,
});

/** A trip with a flight. */
const flyAndStay = (extra: Record<string, unknown> = {}) => RecommendationsRequest.parse({
    surface: 'flight_search',
    trip: {
        destination: { city: 'Seoul', iata: 'SEL' }, origin: { city: 'Manila', iata: 'MNL' },
        departDate: '2027-01-10', returnDate: '2027-01-17', checkIn: '2027-01-10', checkOut: '2027-01-17',
        adults: 2, children: 1, currency: 'USD', locale: 'en',
    },
    ...extra,
});

const entry = (key: string) => PARTNER_CATALOGUE.find(e => e.key === key)!;
/** A Travelpayouts entry: its URL needs only the trip. */
const plain = (key: string) => {
    const e = entry(key);
    if (e.network === 'partnerize') throw new Error(`${key} is a Partnerize entry`);
    return e;
};
/** A Traveloka entry: its URL needs the trip and the campaign's storefront. */
const traveloka = (key: string) => {
    const e = entry(key);
    if (e.network !== 'partnerize') throw new Error(`${key} is not a Partnerize entry`);
    return e;
};
const params = (url: string) => Object.fromEntries(new URL(url).searchParams);
const tracked = (url: string, camref = CAMREF, pubref = 'grok_property') =>
    `https://prf.hn/click/camref:${camref}/pubref:${pubref}/destination:${encodeURIComponent(url)}`;

/** Every program configured; a test that needs one missing unsets it. */
beforeEach(() => {
    cfg.TRAVELOKA_HOTEL_GEOS = new Map([['SEOUL', SEOUL_GEO]]);
    cfg.TRAVELPAYOUTS_API_TOKEN = 'tp-token';
    cfg.TRAVELPAYOUTS_MARKER = '123456';
    cfg.TRAVELPAYOUTS_TRS = '100000';
    cfg.TRAVELPAYOUTS_PROGRAMS = undefined;
});

describe('PARTNER_CATALOGUE', () => {
    it('holds hotel and flight searches only, Traveloka ahead of the Travelpayouts programs', () => {
        expect(PARTNER_CATALOGUE.map(e => `${e.key}:${e.kind}`)).toEqual([
            'traveloka_hotels:hotel', 'traveloka_flights:flight', 'booking:hotel', 'trip_com_flights:flight',
        ]);
    });

    it('builds a Booking.com search for the city, dates, party and currency', () => {
        const url = plain('booking').buildUrl(stay().trip)!;
        expect(url.startsWith('https://www.booking.com/searchresults.html?')).toBe(true);
        expect(params(url)).toEqual({
            ss: 'Seoul', checkin: '2027-01-10', checkout: '2027-01-17',
            group_adults: '2', group_children: '1', no_rooms: '1', selected_currency: 'KRW',
        });
    });

    it('builds a Trip.com flight search for the route, dates and party', () => {
        const url = plain('trip_com_flights').buildUrl(flyAndStay().trip)!;
        expect(url.startsWith('https://www.trip.com/flights/showfarefirst?')).toBe(true);
        expect(params(url)).toEqual({
            dcity: 'mnl', acity: 'sel', ddate: '2027-01-10', rdate: '2027-01-17',
            triptype: 'rt', class: 'y', quantity: '3', curr: 'USD',
        });
    });

    it('offers no Trip.com flight search for a trip without a flight', () => {
        expect(plain('trip_com_flights').buildUrl(stay().trip)).toBeNull();
    });

    it('builds a Traveloka hotel search for the city, from its geo id, with the dates, nights and adults', () => {
        expect(traveloka('traveloka_hotels').buildUrl(stay().trip, TRAVELOKA))
            .toBe(`${TRAVELOKA}/hotel/search?spec=10-01-2027.17-01-2027.7.1.HOTEL_GEO.${SEOUL_GEO}.Seoul.2`);
    });

    it("finds the city's geo id however the city is written, or by its airport code", () => {
        cfg.TRAVELOKA_HOTEL_GEOS = new Map([['KUALA_LUMPUR', '1000'], ['DPS', '2000']]);
        const to = (destination: { city: string; iata?: string }) =>
            traveloka('traveloka_hotels').buildUrl({ ...stay().trip, destination }, TRAVELOKA);
        expect(to({ city: 'kuala lumpur' })).toContain('.HOTEL_GEO.1000.kuala%20lumpur.2');
        expect(to({ city: 'Denpasar', iata: 'DPS' })).toContain('.HOTEL_GEO.2000.Denpasar.2');
    });

    it('keeps dots out of the place name, as spec separates its fields with them', () => {
        cfg.TRAVELOKA_HOTEL_GEOS = new Map([['ST_PETERSBURG', '3000']]);
        expect(traveloka('traveloka_hotels').buildUrl({ ...stay().trip, destination: { city: 'St. Petersburg' } }, TRAVELOKA))
            .toContain('.HOTEL_GEO.3000.St%20Petersburg.2');
    });

    it("opens Traveloka's hotel page for a city with no geo id", () => {
        cfg.TRAVELOKA_HOTEL_GEOS = new Map();
        expect(traveloka('traveloka_hotels').buildUrl(stay().trip, TRAVELOKA)).toBe(`${TRAVELOKA}/hotel`);
    });

    it("opens Traveloka's hotel page for a stay without dates", () => {
        expect(traveloka('traveloka_hotels').buildUrl({ ...stay().trip, checkIn: undefined, checkOut: undefined }, TRAVELOKA))
            .toBe(`${TRAVELOKA}/hotel`);
    });

    it('builds a Traveloka flight search for the route, dates and party', () => {
        const url = traveloka('traveloka_flights').buildUrl(flyAndStay().trip, TRAVELOKA)!;
        expect(url.startsWith(`${TRAVELOKA}/flight/fullsearch?`)).toBe(true);
        expect(params(url)).toEqual({ ap: 'MNL.SEL', dt: '10-01-2027.17-01-2027', ps: '2.1.0', sc: 'ECONOMY' });
    });

    it('marks a one-way Traveloka flight search with NA for the return date', () => {
        const oneWay = { ...flyAndStay().trip, returnDate: undefined };
        expect(params(traveloka('traveloka_flights').buildUrl(oneWay, TRAVELOKA)!).dt).toBe('10-01-2027.NA');
    });

    it("opens Traveloka's flight page for a trip without a flight", () => {
        expect(traveloka('traveloka_flights').buildUrl(stay().trip, TRAVELOKA)).toBe(`${TRAVELOKA}/flight`);
    });
});

describe('partnerCandidates', () => {
    it('makes one unpriced partner candidate per wanted entry, titled by brand', () => {
        expect(partnerCandidates(stay({ want: ['hotel'] }), { traveloka: null })).toEqual([{
            kind: 'hotel', source: 'partner', network: 'travelpayouts', title: 'Booking.com', brand: 'Booking.com',
            facts: {}, price: null,
            target: { type: 'external', url: plain('booking').buildUrl(stay().trip) },
        }]);
    });

    it('keeps catalogue order and skips entries the trip cannot use', () => {
        expect(partnerCandidates(stay(), ID_CTX).map(c => `${c.brand}:${c.kind}`)).toEqual([
            'Traveloka:hotel', 'Traveloka:flight', 'Booking.com:hotel',
        ]);
    });

    it("tracks a Traveloka link through Partnerize, with the page's sub id as pubref", () => {
        const [c] = partnerCandidates(stay({ want: ['flight'] }), ID_CTX);
        expect(c).toEqual({
            kind: 'flight', source: 'partner', network: 'partnerize', title: 'Traveloka', brand: 'Traveloka',
            facts: {}, price: null,
            target: { type: 'external', url: tracked(`${TRAVELOKA}/flight`) },
        });
    });

    it("opens a Traveloka link on the visitor's campaign storefront, tracked by that campaign's camref", () => {
        const malaysia: LinkContext = { traveloka: { market: 'MY', site: 'https://www.traveloka.com/en-my', camref: 'my1' } };
        const [c] = partnerCandidates(stay({ want: ['flight'] }), malaysia);
        expect(c.target).toEqual({ type: 'external', url: tracked('https://www.traveloka.com/en-my/flight', 'my1') });
    });

    it('offers no Traveloka candidate while the visitor has no Traveloka campaign', () => {
        expect(partnerCandidates(stay(), { traveloka: null }).map(c => c.brand)).not.toContain('Traveloka');
    });

    it('offers no Travelpayouts candidate until Travelpayouts is configured', () => {
        cfg.TRAVELPAYOUTS_TRS = undefined;
        expect(new Set(partnerCandidates(stay(), ID_CTX).map(c => c.network))).toEqual(new Set(['partnerize']));
    });

    it('offers only the Travelpayouts programs TRAVELPAYOUTS_PROGRAMS names, however they are written', () => {
        // Booking.com waits for 5,000 monthly users; Trip.com is listed as joined
        cfg.TRAVELPAYOUTS_PROGRAMS = ' trip.com ,AVIASALES';
        expect(partnerCandidates(flyAndStay(), ID_CTX).filter(c => c.network === 'travelpayouts').map(c => c.brand))
            .toEqual(['Trip.com']);
    });

    it('offers every Travelpayouts program while TRAVELPAYOUTS_PROGRAMS is empty', () => {
        cfg.TRAVELPAYOUTS_PROGRAMS = ' ';
        expect(partnerCandidates(flyAndStay(), ID_CTX).filter(c => c.network === 'travelpayouts').map(c => c.brand))
            .toEqual(['Booking.com', 'Trip.com']);
    });

    it('skips an entry that cannot build a URL for this trip', () => {
        const catalogue: PartnerEntry[] = [{
            key: 'needs-country', brand: 'Needs Country', kind: 'hotel', network: 'travelpayouts',
            buildUrl: t => (t.destination.countryCode ? `https://hotels.example/${t.destination.countryCode}` : null),
        }];
        expect(partnerCandidates(stay(), ID_CTX, catalogue)).toEqual([]);
    });
});
