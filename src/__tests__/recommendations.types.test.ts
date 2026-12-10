import { describe, it, expect } from 'vitest';
import { RecommendationsRequest, wants, compactFacts } from '@/lib/recommendations/types';

const BASE = {
    surface: 'hotel_search',
    trip: { destination: { city: 'Seoul', iata: 'sel' }, adults: 2, currency: 'usd', locale: 'en' },
};
const withTrip = (trip: Record<string, unknown>) => ({ ...BASE, trip: { ...BASE.trip, ...trip } });

describe('RecommendationsRequest', () => {
    it('accepts a minimal request, normalises codes and fills the default limit', () => {
        const r = RecommendationsRequest.parse(BASE);
        expect(r.trip.currency).toBe('USD');
        expect(r.trip.destination.iata).toBe('SEL');
        expect(r.limit).toBe(4);
    });

    it('refuses a checkOut that is not after checkIn', () => {
        expect(() => RecommendationsRequest.parse(withTrip({ checkIn: '2027-01-10', checkOut: '2027-01-10' }))).toThrow();
    });

    it('refuses a returnDate before departDate', () => {
        expect(() => RecommendationsRequest.parse(withTrip({ departDate: '2027-01-10', returnDate: '2027-01-09' }))).toThrow();
    });

    it('refuses a date that is not YYYY-MM-DD', () => {
        expect(() => RecommendationsRequest.parse(withTrip({ checkIn: '10/01/2027' }))).toThrow();
    });

    it('refuses more than 10 own hotels', () => {
        const hotels = Array.from({ length: 11 }, (_, i) => ({ id: `h${i}`, name: `Hotel ${i}`, nightlyRate: 50 }));
        expect(() => RecommendationsRequest.parse({ ...BASE, ownResults: { hotels } })).toThrow();
    });

    it('refuses a hotel name longer than 120 characters', () => {
        const hotels = [{ id: 'h1', name: 'x'.repeat(121), nightlyRate: 50 }];
        expect(() => RecommendationsRequest.parse({ ...BASE, ownResults: { hotels } })).toThrow();
    });

    it('refuses a limit above 6', () => {
        expect(() => RecommendationsRequest.parse({ ...BASE, limit: 7 })).toThrow();
    });

    it('refuses an unknown surface', () => {
        expect(() => RecommendationsRequest.parse({ ...BASE, surface: 'homepage' })).toThrow();
    });
});

describe('wants', () => {
    it('wants every kind when the request names none', () => {
        expect(wants({}, 'airport_service')).toBe(true);
    });

    it('wants only the kinds the request names', () => {
        expect(wants({ want: ['hotel'] }, 'hotel')).toBe(true);
        expect(wants({ want: ['hotel'] }, 'flight')).toBe(false);
    });
});

describe('compactFacts', () => {
    it('drops undefined values and keeps false and zero', () => {
        expect(compactFacts({ a: 1, b: undefined, c: false, d: 0 })).toEqual({ a: 1, c: false, d: 0 });
    });
});
