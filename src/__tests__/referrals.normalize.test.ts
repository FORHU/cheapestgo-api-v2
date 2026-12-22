import { describe, it, expect, vi } from 'vitest';

// The mock builds its links with the Aviasales provider's helpers, whose module counts calls in Redis.
vi.mock('@/lib/redis', () => ({ redis: {} }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { cheapestPerFlight, localTime, toReferralOffer } from '@/lib/referrals/normalize';
import { mockReferralResults } from '@/lib/referrals/mock';
import { ReferralFlightSearch, type ReferralFlightResult } from '@/lib/referrals/types';

const search = (over: Record<string, unknown> = {}) => ReferralFlightSearch.parse({
    origin: 'MNL', destination: 'ICN', departureDate: '2027-01-12', adults: 2, children: 1, currency: 'USD', ...over,
});

const fare = (over: Partial<ReferralFlightResult> = {}): ReferralFlightResult => ({
    partner: 'aviasales',
    id: 'UO|UO535|UO616',
    price: { amount: 164.53, currency: 'USD' },
    mainAirline: 'UO',
    slices: [{
        departureAt: '2027-01-12T20:40:00+08:00',
        arrivalAt: '2027-01-13T05:30:00+09:00',
        legs: [
            { origin: 'MNL', destination: 'HKG', departureAt: '2027-01-12T20:40:00+08:00', arrivalAt: '2027-01-12T23:10:00+08:00', airline: 'UO', flightNumber: 'UO535' },
            { origin: 'HKG', destination: 'ICN', departureAt: '2027-01-13T01:15:00+08:00', arrivalAt: '2027-01-13T05:30:00+09:00', airline: 'UO', flightNumber: 'UO616' },
        ],
    }],
    totalDurationMinutes: 470,
    foundAt: '2026-12-13T10:00:00.000Z',
    ticketPath: '/MNL1201ICN1?t=x',
    cabinClass: 'economy',
    ...over,
});

describe('toReferralOffer', () => {
    it("draws a fare in the flight card's shape: a segment per flight, its stops, local times", () => {
        const offer = toReferralOffer(fare(), search(), 'https://www.aviasales.com/search/MNL1201ICN1?t=x&marker=1');
        expect(offer.offerId).toBe('aviasales:UO|UO535|UO616');
        expect(offer.source).toBe('aviasales');
        expect(offer.segments.map(s => [s.segmentIndex, s.flightNumber, s.departure.time, s.arrival.time])).toEqual([
            [0, 'UO535', '2027-01-12T20:40:00', '2027-01-12T23:10:00'],
            [0, 'UO616', '2027-01-13T01:15:00', '2027-01-13T05:30:00'],
        ]);
        expect(offer.segments[0].duration).toBe(150);
        expect(offer.totalStops).toBe(1);
        // Across the time zones: 20:40 +08 to 05:30 +09 next morning is 7h50.
        expect(offer.sliceDurations).toEqual([470]);
        expect(offer.tripType).toBe('one-way');
    });

    it('names the airline, from the shared table or the partner\'s own extras, else its code', () => {
        const named = (airline: string) => toReferralOffer(
            fare({ slices: [{ ...fare().slices[0], legs: [{ ...fare().slices[0].legs[0], airline }] }] }), search(), 'https://www.aviasales.com/search/x',
        ).segments[0].airlineName;
        expect(named('UO')).toBe('HK Express');
        expect(named('5J')).toBe('Cebu Pacific');
        expect(named('Q9')).toBe('Q9');
    });

    it("prices it per adult, with an estimated total for each adult and child", () => {
        const offer = toReferralOffer(fare(), search(), 'link');
        expect(offer.price).toEqual({ total: 493.59, base: 493.59, taxes: 0, currency: 'USD', pricePerAdult: 164.53 });
    });

    it('carries its referral link and says whether the price is a recently found one', () => {
        expect(toReferralOffer(fare(), search(), 'link').referral)
            .toEqual({ partner: 'aviasales', deepLink: 'link', recentlyFound: true, foundAt: '2026-12-13T10:00:00.000Z' });
        expect(toReferralOffer(fare({ foundAt: null }), search(), 'link').referral.recentlyFound).toBe(false);
    });

    it('claims nothing it does not know: not refundable-or-not terms, no bags', () => {
        const offer = toReferralOffer(fare(), search(), 'link') as unknown as Record<string, unknown>;
        expect(offer.farePolicy).toBeUndefined();
        expect(offer.baggage).toBeUndefined();
    });
});

describe('cheapestPerFlight', () => {
    it('keeps one fare per flight, the cheapest, and sorts cheapest first', () => {
        const out = cheapestPerFlight([
            fare({ id: 'b', price: { amount: 200, currency: 'USD' } }),
            fare({ id: 'a', price: { amount: 190, currency: 'USD' } }),
            fare({ id: 'b', price: { amount: 180, currency: 'USD' } }),
        ]);
        expect(out.map(f => [f.id, f.price.amount])).toEqual([['b', 180], ['a', 190]]);
    });
});

describe('localTime', () => {
    it('drops the offset and keeps the airport clock', () => {
        expect(localTime('2027-01-13T05:30:00+09:00')).toBe('2027-01-13T05:30:00');
        expect(localTime('2027-01-13T05:30+09:00')).toBe('2027-01-13T05:30:00');
    });
});

describe('mockReferralResults', () => {
    it('gives the same search the same believable fares, in its currency', () => {
        const a = mockReferralResults(search({ currency: 'KRW' }), new Date('2026-12-15T00:00:00Z'));
        const b = mockReferralResults(search({ currency: 'KRW' }), new Date('2026-12-15T00:00:00Z'));
        expect(a).toEqual(b);
        expect(a.length).toBeGreaterThanOrEqual(6);
        expect(a.every(f => f.price.currency === 'KRW' && Number.isInteger(f.price.amount) && f.price.amount > 10_000)).toBe(true);
        expect(a.some(f => f.slices[0].legs.length === 2)).toBe(true);
        expect(a.every(f => f.slices[0].legs[0].origin === 'MNL' && f.slices[0].legs.at(-1)!.destination === 'ICN')).toBe(true);
    });

    it('flies back on a round trip, and falls back to dollars for a currency it does not know', () => {
        const fares = mockReferralResults(search({ returnDate: '2027-01-19', currency: 'XYZ' }));
        expect(fares.every(f => f.slices.length === 2 && f.price.currency === 'USD')).toBe(true);
        expect(fares[0].slices[1].legs[0].origin).toBe('ICN');
    });
});
