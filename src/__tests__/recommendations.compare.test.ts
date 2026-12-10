import { describe, it, expect } from 'vitest';
import { CompareRequest } from '@/lib/recommendations/types';
import { BRAND_ORDER, MAX_COMPARE, MAX_OFFERS, rankOffers, rankPrice } from '@/lib/recommendations/compare';
import type { Candidate } from '@/lib/recommendations/types';

const BODY = {
    surface: 'flight_search',
    trip: {
        destination: { city: 'Seoul', iata: 'SEL' }, origin: { iata: 'MNL' },
        departDate: '2027-01-10', adults: 2, currency: 'usd', locale: 'en',
    },
};

describe('CompareRequest', () => {
    it('accepts the two search pages', () => {
        expect(CompareRequest.parse(BODY).surface).toBe('flight_search');
        expect(CompareRequest.parse({ ...BODY, surface: 'hotel_search' }).surface).toBe('hotel_search');
    });

    it('refuses any other page', () => {
        expect(CompareRequest.safeParse({ ...BODY, surface: 'property' }).success).toBe(false);
    });

    it('keeps the trip rules, and drops want and anything else it does not know', () => {
        const parsed = CompareRequest.parse({ ...BODY, want: ['hotel'], limit: 2 });
        expect(parsed.trip.currency).toBe('USD');
        expect(parsed).not.toHaveProperty('want');
        expect(parsed).not.toHaveProperty('limit');
    });
});

const ownFlight = (id: string, total: number): Candidate => ({
    id, kind: 'flight', source: 'cheapestgo', network: null, title: id, brand: null, facts: {},
    price: { amount: total, currency: 'USD', basis: 'total' }, target: { type: 'flight_offer', offerId: id },
});
const ownHotel = (id: string, nightly: number): Candidate => ({
    id, kind: 'hotel', source: 'cheapestgo', network: null, title: id, brand: null, facts: {},
    price: { amount: nightly, currency: 'USD', basis: 'nightly' }, target: { type: 'hotel', hotelId: id },
});
const fare = (id: string, amount: number, brand = 'Aviasales'): Candidate => ({
    id, kind: 'flight', source: 'partner', network: 'travelpayouts', title: id, brand, facts: {},
    price: { amount, currency: 'USD', basis: 'from' },
    target: { type: 'external', url: `https://www.aviasales.com/${id}` },
});
const link = (id: string, brand: string, kind: Candidate['kind'], extra: Partial<Candidate> = {}): Candidate => ({
    id, kind, source: 'partner', network: 'partnerize', title: brand, brand, facts: {}, price: null,
    target: { type: 'external', url: `https://partner.example/${id}` }, ...extra,
});
const ids = (items: Array<{ id: string } | { candidate: { id: string } }>) =>
    items.map(c => ('candidate' in c ? c.candidate.id : c.id));

describe('rankPrice', () => {
    it('reads a hotel by the night', () => {
        expect(rankPrice(ownHotel('h', 60), 2)).toEqual({ amount: 60, currency: 'USD', per: 'night' });
    });

    it("divides our party's fare total by the travellers, to the cent", () => {
        expect(rankPrice(ownFlight('f', 1000), 3)).toEqual({ amount: 333.33, currency: 'USD', per: 'traveller' });
    });

    it("takes an Aviasales fare as one traveller's already", () => {
        expect(rankPrice(fare('a', 182), 3)).toEqual({ amount: 182, currency: 'USD', per: 'traveller' });
    });

    it('has nothing to rank on without a price', () => {
        expect(rankPrice(link('t', 'Traveloka', 'flight'), 1)).toBeNull();
    });
});

describe('rankOffers', () => {
    it("ranks our cheapest offer with every partner fare, cheapest first", () => {
        const { offers } = rankOffers([
            ownFlight('f-dear', 900), ownFlight('f-cheap', 600), fare('a-dear', 350), fare('a-cheap', 182),
        ], 'flight', 2);
        // ours: 600 for two is 300 each, and only our cheapest is compared (the page lists the rest);
        // each Aviasales fare is a row of its own
        expect(ids(offers)).toEqual(['a-cheap', 'f-cheap', 'a-dear']);
        expect(offers.map(o => o.rankPrice.amount)).toEqual([182, 300, 350]);
    });

    it('puts our offer first on a tie', () => {
        expect(ids(rankOffers([fare('a', 300), ownFlight('f', 300)], 'flight', 1).offers)).toEqual(['f', 'a']);
    });

    it('offers partners without a price as links in brand order, never ranked', () => {
        const { offers, compare } = rankOffers([
            link('trip', 'Trip.com', 'flight'), link('tvl', 'Traveloka', 'flight'), ownFlight('f', 300),
        ], 'flight', 1);
        expect(ids(offers)).toEqual(['f']);
        expect(ids(compare)).toEqual(['tvl', 'trip']);
        expect(BRAND_ORDER.indexOf('Traveloka')).toBeLessThan(BRAND_ORDER.indexOf('Trip.com'));
    });

    it('puts a brand not in the order after the listed ones, as gathered', () => {
        const { compare } = rankOffers([
            link('x', 'Zeta Hotels', 'hotel'), link('y', 'Alpha Stays', 'hotel'), link('b', 'Booking.com', 'hotel'),
        ], 'hotel', 1);
        expect(ids(compare)).toEqual(['b', 'x', 'y']);
    });

    it("offers one link per brand: a deal before the brand's general link", () => {
        const deal = link('tvl-deal', 'Traveloka', 'hotel', {
            title: 'Seoul stays, 10% off', deal: { endsOn: null, code: 'CG10', terms: null },
        });
        const { compare } = rankOffers([deal, link('tvl', 'Traveloka', 'hotel'), link('b', 'Booking.com', 'hotel')], 'hotel', 1);
        expect(ids(compare)).toEqual(['tvl-deal', 'b']);
    });

    it('does not offer a link for a brand that already has a priced row', () => {
        expect(rankOffers([fare('a', 182), link('a-link', 'Aviasales', 'flight')], 'flight', 1).compare).toEqual([]);
    });

    it('ignores candidates of another kind', () => {
        const { offers, compare } = rankOffers([
            ownHotel('h', 60), link('tvl', 'Traveloka', 'hotel'), ownFlight('f', 300),
        ], 'flight', 1);
        expect(ids(offers)).toEqual(['f']);
        expect(compare).toEqual([]);
    });

    it('keeps at most MAX_OFFERS rows and MAX_COMPARE links', () => {
        const fares = Array.from({ length: MAX_OFFERS + 3 }, (_, i) => fare(`a${i}`, 100 + i, `Brand ${i}`));
        const links = Array.from({ length: 8 }, (_, i) => link(`l${i}`, `Other ${i}`, 'flight'));
        const { offers, compare } = rankOffers([...fares, ...links], 'flight', 1);
        expect(offers).toHaveLength(MAX_OFFERS);
        expect(compare).toHaveLength(MAX_COMPARE);
    });
});
