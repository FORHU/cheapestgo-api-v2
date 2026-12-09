import { describe, it, expect } from 'vitest';
import { rankFallback } from '@/lib/recommendations/fallback';
import type { Candidate } from '@/lib/recommendations/types';

const own = (id: string, kind: 'hotel' | 'flight', amount: number): Candidate => ({
    id, kind, source: 'cheapestgo', network: null, title: id, brand: null, facts: {},
    price: { amount, currency: 'USD', basis: kind === 'hotel' ? 'nightly' : 'total' },
    target: kind === 'hotel' ? { type: 'hotel', hotelId: id } : { type: 'flight_offer', offerId: id },
});
const fare = (id: string, amount: number): Candidate => ({
    id, kind: 'flight', source: 'partner', network: 'travelpayouts', title: id, brand: 'Aviasales', facts: {},
    price: { amount, currency: 'USD', basis: 'from' },
    target: { type: 'external', url: `https://www.aviasales.com/${id}` },
});
const partner = (id: string, kind: Candidate['kind']): Candidate => ({
    id, kind, source: 'partner', network: 'travelpayouts', title: id, brand: id, facts: {}, price: null,
    target: { type: 'external', url: `https://partner.example/${id}` },
});

const ALL = [
    own('h-dear', 'hotel', 140), own('h-cheap', 'hotel', 60), own('f1', 'flight', 300),
    fare('a-dear', 250), fare('a-cheap', 182),
    partner('booking', 'hotel'), partner('trip-flights', 'flight'), partner('gyg', 'activity'), partner('klook', 'activity'),
];

describe('rankFallback', () => {
    it('takes the cheapest own hotel, own flight and partner fare, then the first partner offer of each kind no partner holds', () => {
        // the fare holds the partner flight place, so the unpriced flight link is left out
        expect(rankFallback(ALL, 6)).toEqual([
            { id: 'h-cheap', reason: null },
            { id: 'f1', reason: null },
            { id: 'a-cheap', reason: null },
            { id: 'booking', reason: null },
            { id: 'gyg', reason: null },
        ]);
    });

    it("shows a partner's hotel and flight beside CheapestGo's own", () => {
        expect(rankFallback([
            own('h1', 'hotel', 60), own('f1', 'flight', 300), partner('traveloka-hotels', 'hotel'), partner('traveloka-flights', 'flight'),
        ], 4).map(r => r.id)).toEqual(['h1', 'f1', 'traveloka-hotels', 'traveloka-flights']);
    });

    it('stops at the limit', () => {
        expect(rankFallback(ALL, 2).map(r => r.id)).toEqual(['h-cheap', 'f1']);
    });

    it('uses an unpriced partner flight when no flight is shown yet', () => {
        expect(rankFallback([own('h1', 'hotel', 60), partner('trip-flights', 'flight'), partner('gyg', 'activity')], 4).map(r => r.id))
            .toEqual(['h1', 'trip-flights', 'gyg']);
    });

    it('ranks partners alone, in their order, when nothing is priced', () => {
        expect(rankFallback([partner('booking', 'hotel'), partner('gyg', 'activity')], 4).map(r => r.id))
            .toEqual(['booking', 'gyg']);
    });
});
