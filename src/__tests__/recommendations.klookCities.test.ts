import { describe, it, expect } from 'vitest';
import { klookCityId } from '@/lib/recommendations/klookCities';

describe('klookCityId', () => {
    it('finds a listed city however it is written', () => {
        expect(klookCityId({ city: 'Seoul', countryCode: 'KR' })).toBe(13);
        expect(klookCityId({ city: ' kuala lumpur ' })).toBe(49);
        expect(klookCityId({ city: 'Cebu' })).toBe(klookCityId({ city: 'Cebu City' }));
    });

    it('has no id for a city not listed', () => {
        expect(klookCityId({ city: 'Reykjavik', countryCode: 'IS' })).toBeNull();
        expect(klookCityId({ city: '서울', countryCode: 'KR' })).toBeNull();
    });

    it('has no id for a namesake in another country', () => {
        expect(klookCityId({ city: 'Manila', countryCode: 'US' })).toBeNull();
    });
});
