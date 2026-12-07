import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({ COMFORTPASS_REFERRAL_URL: undefined as string | undefined }));
vi.mock('@/config', () => ({ config: cfg }));

import { partnerCandidates } from '@/lib/recommendations/candidates/partners';
import { PARTNER_CATALOGUE, type PartnerEntry } from '@/lib/recommendations/partnerCatalogue';
import { RecommendationsRequest } from '@/lib/recommendations/types';

const REFERRAL = 'https://comfortpass.travel/?ref=cheapestgo';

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

beforeEach(() => { cfg.COMFORTPASS_REFERRAL_URL = REFERRAL; });

describe('PARTNER_CATALOGUE', () => {
    it('builds a Booking.com search for the city, dates, party and currency', () => {
        const url = entry('booking').buildUrl(stay().trip)!;
        expect(url.startsWith('https://www.booking.com/searchresults.html?')).toBe(true);
        expect(params(url)).toEqual({
            ss: 'Seoul', checkin: '2027-01-10', checkout: '2027-01-17',
            group_adults: '2', group_children: '1', no_rooms: '1', selected_currency: 'KRW',
        });
    });

    it('builds a Trip.com hotel search for the city, dates, party and currency', () => {
        const url = entry('trip_com_hotels').buildUrl(stay().trip)!;
        expect(url.startsWith('https://www.trip.com/hotels/list?')).toBe(true);
        expect(params(url)).toEqual({
            searchWord: 'Seoul', checkIn: '2027-01-10', checkOut: '2027-01-17',
            adult: '2', children: '1', crn: '1', curr: 'KRW',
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
});

describe('partnerCandidates', () => {
    it('makes one unpriced partner candidate per wanted entry, titled by brand', () => {
        expect(partnerCandidates(stay({ want: ['activity'] }))).toEqual([{
            kind: 'activity', source: 'partner', network: 'travelpayouts', title: 'GetYourGuide', brand: 'GetYourGuide',
            facts: {}, price: null,
            target: { type: 'external', url: 'https://www.getyourguide.com/s/?q=Seoul' },
        }]);
    });

    it('keeps catalogue order and skips entries the trip cannot use', () => {
        expect(partnerCandidates(stay()).map(c => `${c.brand}:${c.kind}`))
            .toEqual(['Booking.com:hotel', 'Trip.com:hotel', 'GetYourGuide:activity']);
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
