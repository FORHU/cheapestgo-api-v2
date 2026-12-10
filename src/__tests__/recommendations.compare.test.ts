import { describe, it, expect } from 'vitest';
import { CompareRequest } from '@/lib/recommendations/types';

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
