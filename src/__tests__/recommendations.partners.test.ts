import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    COMFORTPASS_REFERRAL_URL: undefined as string | undefined,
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

const REFERRAL = 'https://comfortpass.travel/?ref=cheapestgo';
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
/** A Travelpayouts or direct entry: its URL needs only the trip. */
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

/** Every program configured; a test that needs one missing unsets it. */
beforeEach(() => {
    cfg.COMFORTPASS_REFERRAL_URL = REFERRAL;
    cfg.TRAVELOKA_HOTEL_GEOS = new Map([['SEOUL', SEOUL_GEO]]);
    cfg.TRAVELPAYOUTS_API_TOKEN = 'tp-token';
    cfg.TRAVELPAYOUTS_MARKER = '123456';
    cfg.TRAVELPAYOUTS_TRS = '100000';
    cfg.TRAVELPAYOUTS_PROGRAMS = undefined;
});

describe('PARTNER_CATALOGUE', () => {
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

    // Aviasales' own search URLs: origin, day and month out, destination, day and month back, then
    // the adults and children as digits.
    it('builds an Aviasales search for the route, dates and party', () => {
        expect(plain('aviasales_search').buildUrl(flyAndStay().trip)).toBe('https://www.aviasales.com/search/MNL1001SEL170121');
    });

    it('builds a one-way Aviasales search for adults alone', () => {
        const trip = flyAndStay({ trip: { ...flyAndStay().trip, returnDate: undefined, children: 0 } }).trip;
        expect(plain('aviasales_search').buildUrl(trip)).toBe('https://www.aviasales.com/search/MNL1001SEL2');
    });

    it('offers no Aviasales search for a trip without a flight', () => {
        expect(plain('aviasales_search').buildUrl(stay().trip)).toBeNull();
    });

    it('offers no Trip.com flight search for a trip without a flight', () => {
        expect(plain('trip_com_flights').buildUrl(stay().trip)).toBeNull();
    });

    it('builds a Klook hotel search for the city, dates and adults', () => {
        const url = plain('klook_hotels').buildUrl(stay().trip)!;
        expect(url.startsWith('https://www.klook.com/hotels/searchresult/?')).toBe(true);
        // the child is left out: Klook asks for ages, which a trip does not carry
        expect(params(url)).toEqual({
            city_id: '13', stype: 'city', svalue: '13',
            check_in: '2027-01-10', check_out: '2027-01-17', room_num: '1', adult_num: '2', child_num: '0',
        });
    });

    it("opens Klook's hotel page for a city with no Klook id, or a stay without dates", () => {
        const klook = plain('klook_hotels');
        expect(klook.buildUrl({ ...stay().trip, destination: { city: 'Reykjavik' } })).toBe('https://www.klook.com/hotels/');
        expect(klook.buildUrl({ ...stay().trip, checkIn: undefined, checkOut: undefined })).toBe('https://www.klook.com/hotels/');
    });

    it('builds a Klook search for the city', () => {
        expect(plain('klook_activities').buildUrl(stay().trip)).toBe('https://www.klook.com/search/result/?query=Seoul');
    });

    it('builds a GetYourGuide search for the city', () => {
        expect(plain('getyourguide').buildUrl(stay().trip)).toBe('https://www.getyourguide.com/s/?q=Seoul');
    });

    it('uses the ComfortPass referral link as issued for a trip with a flight', () => {
        expect(plain('comfortpass').buildUrl(flyAndStay().trip)).toBe(REFERRAL);
    });

    it('offers no ComfortPass link for a trip without a flight', () => {
        expect(plain('comfortpass').buildUrl(stay().trip)).toBeNull();
    });

    it('offers no ComfortPass link until its referral URL is configured', () => {
        cfg.COMFORTPASS_REFERRAL_URL = undefined;
        expect(plain('comfortpass').buildUrl(flyAndStay().trip)).toBeNull();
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

    it('builds a Traveloka activities search for the city', () => {
        expect(traveloka('traveloka_activities').buildUrl(stay().trip, TRAVELOKA)).toBe(`${TRAVELOKA}/activities/search?q=Seoul`);
    });

    it('searches Traveloka eSIMs by destination country, in English', () => {
        const trip = { ...stay().trip, destination: { city: 'Seoul', countryCode: 'KR' } };
        const url = traveloka('traveloka_esim').buildUrl(trip, TRAVELOKA)!;
        expect(url.startsWith(`${TRAVELOKA}/activities/search?`)).toBe(true);
        expect(params(url)).toEqual({ q: 'eSIM South Korea' });
    });

    it('searches Traveloka eSIMs by city when the country is unknown', () => {
        expect(params(traveloka('traveloka_esim').buildUrl(stay().trip, TRAVELOKA)!)).toEqual({ q: 'eSIM Seoul' });
    });

    it("links Traveloka airport transfers to the product's own page", () => {
        expect(traveloka('traveloka_transfer').buildUrl(stay().trip, TRAVELOKA)).toBe(`${TRAVELOKA}/airport-transfer`);
    });
});

describe('partnerCandidates', () => {
    it('makes one unpriced partner candidate per wanted entry, titled by brand', () => {
        expect(partnerCandidates(stay({ want: ['activity'] }), ID_CTX)[0]).toEqual({
            kind: 'activity', source: 'partner', network: 'travelpayouts', title: 'Klook', brand: 'Klook',
            facts: {}, price: null,
            target: { type: 'external', url: 'https://www.klook.com/search/result/?query=Seoul' },
        });
    });

    it('keeps catalogue order and skips entries the trip cannot use', () => {
        expect(partnerCandidates(stay(), ID_CTX).map(c => `${c.brand}:${c.kind}`)).toEqual([
            'Traveloka:hotel', 'Traveloka:flight', 'Klook:hotel', 'Booking.com:hotel', 'Klook:activity', 'GetYourGuide:activity',
            'Traveloka:activity', 'Traveloka:esim', 'Traveloka:transfer',
        ]);
    });

    it("tracks a Traveloka link through Partnerize, with the page's sub id as pubref", () => {
        const [c] = partnerCandidates(stay({ want: ['transfer'] }), ID_CTX);
        expect(c).toEqual({
            kind: 'transfer', source: 'partner', network: 'partnerize', title: 'Traveloka', brand: 'Traveloka',
            facts: {}, price: null,
            target: {
                type: 'external',
                url: `https://prf.hn/click/camref:${CAMREF}/pubref:grok_property/destination:${encodeURIComponent(`${TRAVELOKA}/airport-transfer`)}`,
            },
        });
    });

    it("opens a Traveloka link on the visitor's campaign storefront, tracked by that campaign's camref", () => {
        const malaysia: LinkContext = { traveloka: { market: 'MY', site: 'https://www.traveloka.com/en-my', camref: 'my1' } };
        const [c] = partnerCandidates(stay({ want: ['transfer'] }), malaysia);
        expect(c.target).toEqual({
            type: 'external',
            url: `https://prf.hn/click/camref:my1/pubref:grok_property/destination:${encodeURIComponent('https://www.traveloka.com/en-my/airport-transfer')}`,
        });
    });

    it('offers no Traveloka candidate while the visitor has no Traveloka campaign', () => {
        expect(partnerCandidates(stay(), { traveloka: null }).map(c => c.brand)).not.toContain('Traveloka');
    });

    it('offers no Travelpayouts candidate until Travelpayouts is configured', () => {
        cfg.TRAVELPAYOUTS_TRS = undefined;
        expect(new Set(partnerCandidates(stay(), ID_CTX).map(c => c.network))).toEqual(new Set(['partnerize']));
    });

    it('offers only the Travelpayouts programs TRAVELPAYOUTS_PROGRAMS names, however they are written', () => {
        // Booking.com and GetYourGuide wait for 5,000 monthly users; Klook is joined but not listed here
        cfg.TRAVELPAYOUTS_PROGRAMS = ' trip.com ,AVIASALES';
        expect(partnerCandidates(flyAndStay(), ID_CTX).filter(c => c.network === 'travelpayouts').map(c => c.brand))
            .toEqual(['Aviasales', 'Trip.com']);
    });

    it('offers every Travelpayouts program while TRAVELPAYOUTS_PROGRAMS is empty', () => {
        cfg.TRAVELPAYOUTS_PROGRAMS = ' ';
        expect(partnerCandidates(flyAndStay(), ID_CTX).filter(c => c.network === 'travelpayouts').map(c => c.brand))
            .toEqual(['Klook', 'Booking.com', 'Aviasales', 'Trip.com', 'Klook', 'GetYourGuide']);
    });

    it('marks ComfortPass as a direct partner', () => {
        const [c] = partnerCandidates(flyAndStay({ want: ['airport_service'] }), ID_CTX);
        expect(c).toMatchObject({
            brand: 'ComfortPass', kind: 'airport_service', source: 'partner', network: 'direct',
            target: { type: 'external', url: REFERRAL },
        });
    });

    it('skips an entry that cannot build a URL for this trip', () => {
        const catalogue: PartnerEntry[] = [{
            key: 'needs-country', brand: 'Needs Country', kind: 'esim', network: 'travelpayouts',
            buildUrl: t => (t.destination.countryCode ? `https://esim.example/${t.destination.countryCode}` : null),
        }];
        expect(partnerCandidates(stay(), ID_CTX, catalogue)).toEqual([]);
    });
});
