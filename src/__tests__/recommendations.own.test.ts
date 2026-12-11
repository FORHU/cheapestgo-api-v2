import { describe, it, expect } from 'vitest';
import { ownCandidates } from '@/lib/recommendations/candidates/own';
import { RecommendationsRequest } from '@/lib/recommendations/types';

const request = (extra: Record<string, unknown> = {}) => RecommendationsRequest.parse({
    surface: 'hotel_search',
    trip: { destination: { city: 'Seoul' }, adults: 2, currency: 'KRW', locale: 'ko' },
    ...extra,
});

describe('ownCandidates', () => {
    it('maps an own hotel with its nightly rate in the display currency', () => {
        const [c] = ownCandidates(request({
            ownResults: { hotels: [{ id: 'h1', name: 'Hotel A', nightlyRate: 69680, stars: 4, refundable: true }] },
        }));
        expect(c).toEqual({
            kind: 'hotel', source: 'cheapestgo', network: null, title: 'Hotel A', brand: null,
            facts: { stars: 4, refundable: true },
            price: { amount: 69680, currency: 'KRW', basis: 'nightly' },
            target: { type: 'hotel', hotelId: 'h1' },
        });
    });

    it('maps an own flight with its total price', () => {
        const [c] = ownCandidates(request({
            ownResults: { flights: [{ offerId: 'off_1', carrier: 'Korean Air', total: 420000, stops: 0, durationMinutes: 250, departAt: '2027-01-10T09:00' }] },
        }));
        expect(c).toEqual({
            kind: 'flight', source: 'cheapestgo', network: null, title: 'Korean Air', brand: null,
            facts: { stops: 0, durationMinutes: 250, departAt: '2027-01-10T09:00' },
            // a page that predates the arrival and the airline's code sends neither
            flight: {
                departAt: '2027-01-10T09:00', arriveAt: null, stops: 0, durationMinutes: 250,
                airline: { code: null, name: 'Korean Air' }, flightNumber: null,
            },
            price: { amount: 420000, currency: 'KRW', basis: 'total' },
            target: { type: 'flight_offer', offerId: 'off_1' },
        });
    });

    it("keeps an own flight's arrival, airline code and flight number", () => {
        const [c] = ownCandidates(request({
            ownResults: { flights: [{
                offerId: 'off_1', carrier: 'Korean Air', total: 420000, stops: 0, durationMinutes: 250,
                departAt: '2027-01-10T09:00', arriveAt: '2027-01-10T14:10', airlineCode: 'KE', flightNumber: 'KE624',
            }] },
        }));
        expect(c.flight).toEqual({
            departAt: '2027-01-10T09:00', arriveAt: '2027-01-10T14:10', stops: 0, durationMinutes: 250,
            airline: { code: 'KE', name: 'Korean Air' }, flightNumber: 'KE624',
        });
    });

    it('keeps the order the page sent', () => {
        const out = ownCandidates(request({
            ownResults: { hotels: [
                { id: 'h2', name: 'Second', nightlyRate: 10 },
                { id: 'h1', name: 'First', nightlyRate: 99 },
            ] },
        }));
        expect(out.map(c => c.title)).toEqual(['Second', 'First']);
    });

    it('leaves out kinds the request does not want', () => {
        const out = ownCandidates(request({
            want: ['flight'],
            ownResults: { hotels: [{ id: 'h1', name: 'Hotel A', nightlyRate: 50 }] },
        }));
        expect(out).toEqual([]);
    });

    it('returns nothing when the page sent no results', () => {
        expect(ownCandidates(request())).toEqual([]);
    });
});
