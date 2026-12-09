import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    COMFORTPASS_REFERRAL_URL: undefined as string | undefined,
    TRAVELOKA_INDONESIA_CAMREF: undefined as string | undefined,
    TRAVELOKA_HOTEL_GEOS: new Map<string, string>(),
    TRAVELPAYOUTS_API_TOKEN: undefined as string | undefined,
    TRAVELPAYOUTS_MARKER: undefined as string | undefined,
    TRAVELPAYOUTS_TRS: undefined as string | undefined,
    TRAVELPAYOUTS_PROGRAMS: undefined as string | undefined,
}));
vi.mock('@/config', () => ({ config: cfg }));

import { partnerCandidates } from '@/lib/recommendations/candidates/partners';
import { PARTNER_CATALOGUE, type PartnerEntry } from '@/lib/recommendations/partnerCatalogue';
import { RecommendationsRequest } from '@/lib/recommendations/types';

const REFERRAL = 'https://comfortpass.travel/?ref=cheapestgo';
const CAMREF = '1100lTest';
const TRAVELOKA = 'https://www.traveloka.com/en-id';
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
const params = (url: string) => Object.fromEntries(new URL(url).searchParams);

/** Every program configured; a test that needs one missing unsets it. */
beforeEach(() => {
    cfg.COMFORTPASS_REFERRAL_URL = REFERRAL;
    cfg.TRAVELOKA_INDONESIA_CAMREF = CAMREF;
    cfg.TRAVELOKA_HOTEL_GEOS = new Map([['SEOUL', SEOUL_GEO]]);
    cfg.TRAVELPAYOUTS_API_TOKEN = 'tp-token';
    cfg.TRAVELPAYOUTS_MARKER = '123456';
    cfg.TRAVELPAYOUTS_TRS = '100000';
    cfg.TRAVELPAYOUTS_PROGRAMS = undefined;
});

describe('PARTNER_CATALOGUE', () => {
    it('builds a Booking.com search for the city, dates, party and currency', () => {
        const url = entry('booking').buildUrl(stay().trip)!;
        expect(url.startsWith('https://www.booking.com/searchresults.html?')).toBe(true);
        expect(params(url)).toEqual({
            ss: 'Seoul', checkin: '2027-01-10', checkout: '2027-01-17',
            group_adults: '2', group_children: '1', no_rooms: '1', selected_currency: 'KRW',
        });
    });

    it('builds a Trip.com flight search for the route, dates and party', () => {
        const url = entry('trip_com_flights').buildUrl(flyAndStay().trip)!;
        expect(url.startsWith('https://www.trip.com/flights/showfarefirst?')).toBe(true);
        expect(params(url)).toEqual({
            dcity: 'mnl', acity: 'sel', ddate: '2027-01-10', rdate: '2027-01-17',
            triptype: 'rt', class: 'y', quantity: '3', curr: 'USD',
        });
    });

    it('offers no Trip.com flight search for a trip without a flight', () => {
        expect(entry('trip_com_flights').buildUrl(stay().trip)).toBeNull();
    });

    it('builds a GetYourGuide search for the city', () => {
        expect(entry('getyourguide').buildUrl(stay().trip)).toBe('https://www.getyourguide.com/s/?q=Seoul');
    });

    it('uses the ComfortPass referral link as issued for a trip with a flight', () => {
        expect(entry('comfortpass').buildUrl(flyAndStay().trip)).toBe(REFERRAL);
    });

    it('offers no ComfortPass link for a trip without a flight', () => {
        expect(entry('comfortpass').buildUrl(stay().trip)).toBeNull();
    });

    it('offers no ComfortPass link until its referral URL is configured', () => {
        cfg.COMFORTPASS_REFERRAL_URL = undefined;
        expect(entry('comfortpass').buildUrl(flyAndStay().trip)).toBeNull();
    });

    it('builds a Traveloka hotel search for the city, from its geo id, with the dates, nights and adults', () => {
        expect(entry('traveloka_hotels').buildUrl(stay().trip))
            .toBe(`${TRAVELOKA}/hotel/search?spec=10-01-2027.17-01-2027.7.1.HOTEL_GEO.${SEOUL_GEO}.Seoul.2`);
    });

    it("finds the city's geo id however the city is written, or by its airport code", () => {
        cfg.TRAVELOKA_HOTEL_GEOS = new Map([['KUALA_LUMPUR', '1000'], ['DPS', '2000']]);
        const to = (destination: { city: string; iata?: string }) =>
            entry('traveloka_hotels').buildUrl({ ...stay().trip, destination });
        expect(to({ city: 'kuala lumpur' })).toContain('.HOTEL_GEO.1000.kuala%20lumpur.2');
        expect(to({ city: 'Denpasar', iata: 'DPS' })).toContain('.HOTEL_GEO.2000.Denpasar.2');
    });

    it('keeps dots out of the place name, as spec separates its fields with them', () => {
        cfg.TRAVELOKA_HOTEL_GEOS = new Map([['ST_PETERSBURG', '3000']]);
        expect(entry('traveloka_hotels').buildUrl({ ...stay().trip, destination: { city: 'St. Petersburg' } }))
            .toContain('.HOTEL_GEO.3000.St%20Petersburg.2');
    });

    it("opens Traveloka's hotel page for a city with no geo id", () => {
        cfg.TRAVELOKA_HOTEL_GEOS = new Map();
        expect(entry('traveloka_hotels').buildUrl(stay().trip)).toBe(`${TRAVELOKA}/hotel`);
    });

    it("opens Traveloka's hotel page for a stay without dates", () => {
        expect(entry('traveloka_hotels').buildUrl({ ...stay().trip, checkIn: undefined, checkOut: undefined }))
            .toBe(`${TRAVELOKA}/hotel`);
    });

    it('builds a Traveloka flight search for the route, dates and party', () => {
        const url = entry('traveloka_flights').buildUrl(flyAndStay().trip)!;
        expect(url.startsWith(`${TRAVELOKA}/flight/fullsearch?`)).toBe(true);
        expect(params(url)).toEqual({ ap: 'MNL.SEL', dt: '10-01-2027.17-01-2027', ps: '2.1.0', sc: 'ECONOMY' });
    });

    it('marks a one-way Traveloka flight search with NA for the return date', () => {
        const oneWay = { ...flyAndStay().trip, returnDate: undefined };
        expect(params(entry('traveloka_flights').buildUrl(oneWay)!).dt).toBe('10-01-2027.NA');
    });

    it("opens Traveloka's flight page for a trip without a flight", () => {
        expect(entry('traveloka_flights').buildUrl(stay().trip)).toBe(`${TRAVELOKA}/flight`);
    });

    it('builds a Traveloka activities search for the city', () => {
        expect(entry('traveloka_activities').buildUrl(stay().trip)).toBe(`${TRAVELOKA}/activities/search?q=Seoul`);
    });

    it('searches Traveloka eSIMs by destination country, in English', () => {
        const trip = { ...stay().trip, destination: { city: 'Seoul', countryCode: 'KR' } };
        const url = entry('traveloka_esim').buildUrl(trip)!;
        expect(url.startsWith(`${TRAVELOKA}/activities/search?`)).toBe(true);
        expect(params(url)).toEqual({ q: 'eSIM South Korea' });
    });

    it('searches Traveloka eSIMs by city when the country is unknown', () => {
        expect(params(entry('traveloka_esim').buildUrl(stay().trip)!)).toEqual({ q: 'eSIM Seoul' });
    });

    it("links Traveloka airport transfers to the product's own page", () => {
        expect(entry('traveloka_transfer').buildUrl(stay().trip)).toBe(`${TRAVELOKA}/airport-transfer`);
    });
});

describe('partnerCandidates', () => {
    it('makes one unpriced partner candidate per wanted entry, titled by brand', () => {
        expect(partnerCandidates(stay({ want: ['activity'] }))[0]).toEqual({
            kind: 'activity', source: 'partner', network: 'travelpayouts', title: 'GetYourGuide', brand: 'GetYourGuide',
            facts: {}, price: null,
            target: { type: 'external', url: 'https://www.getyourguide.com/s/?q=Seoul' },
        });
    });

    it('keeps catalogue order and skips entries the trip cannot use', () => {
        expect(partnerCandidates(stay()).map(c => `${c.brand}:${c.kind}`)).toEqual([
            'Traveloka:hotel', 'Traveloka:flight', 'Booking.com:hotel', 'GetYourGuide:activity',
            'Traveloka:activity', 'Traveloka:esim', 'Traveloka:transfer',
        ]);
    });

    it("tracks a Traveloka link through Partnerize, with the page's sub id as pubref", () => {
        const [c] = partnerCandidates(stay({ want: ['transfer'] }));
        expect(c).toEqual({
            kind: 'transfer', source: 'partner', network: 'partnerize', title: 'Traveloka', brand: 'Traveloka',
            facts: {}, price: null,
            target: {
                type: 'external',
                url: `https://prf.hn/click/camref:${CAMREF}/pubref:grok_property/destination:${encodeURIComponent(`${TRAVELOKA}/airport-transfer`)}`,
            },
        });
    });

    it('offers no Traveloka candidate until its camref is configured', () => {
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        expect(partnerCandidates(stay()).map(c => c.brand)).not.toContain('Traveloka');
    });

    it('offers no Travelpayouts candidate until Travelpayouts is configured', () => {
        cfg.TRAVELPAYOUTS_TRS = undefined;
        expect(new Set(partnerCandidates(stay()).map(c => c.network))).toEqual(new Set(['partnerize']));
    });

    it('offers only the Travelpayouts programs TRAVELPAYOUTS_PROGRAMS names, however they are written', () => {
        // Booking.com and GetYourGuide wait for 5,000 monthly users; Trip.com is listed as joined
        cfg.TRAVELPAYOUTS_PROGRAMS = ' trip.com ,AVIASALES';
        expect(partnerCandidates(flyAndStay()).filter(c => c.network === 'travelpayouts').map(c => c.brand))
            .toEqual(['Trip.com']);
    });

    it('offers every Travelpayouts program while TRAVELPAYOUTS_PROGRAMS is empty', () => {
        cfg.TRAVELPAYOUTS_PROGRAMS = ' ';
        expect(partnerCandidates(flyAndStay()).filter(c => c.network === 'travelpayouts').map(c => c.brand))
            .toEqual(['Booking.com', 'Trip.com', 'GetYourGuide']);
    });

    it('marks ComfortPass as a direct partner', () => {
        const [c] = partnerCandidates(flyAndStay({ want: ['airport_service'] }));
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
        expect(partnerCandidates(stay(), catalogue)).toEqual([]);
    });
});
