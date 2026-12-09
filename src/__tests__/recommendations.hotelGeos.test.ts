import { describe, it, expect } from 'vitest';
import { parseHotelGeos, placeKey } from '@/lib/recommendations/hotelGeos';

describe('placeKey', () => {
    it('writes a city name the way its variable is named', () => {
        expect(placeKey('Kuala Lumpur')).toBe('KUALA_LUMPUR');
        expect(placeKey('Ho Chi Minh City')).toBe('HO_CHI_MINH_CITY');
    });

    it('drops accents and stray punctuation', () => {
        expect(placeKey('  São Paulo ')).toBe('SAO_PAULO');
        expect(placeKey('St. Petersburg')).toBe('ST_PETERSBURG');
    });
});

describe('parseHotelGeos', () => {
    it('reads one geo id per TRAVELOKA_HOTEL_GEO_<CITY> variable, keyed by the city', () => {
        const { geos, problems } = parseHotelGeos({
            TRAVELOKA_HOTEL_GEO_PATTAYA: '10000061',
            TRAVELOKA_HOTEL_GEO_KUALA_LUMPUR: '1234',
            TRAVELOKA_INDONESIA_CAMREF: '1100lTest',
        });
        expect(Object.fromEntries(geos)).toEqual({ PATTAYA: '10000061', KUALA_LUMPUR: '1234' });
        expect(problems).toEqual([]);
    });

    it('takes the name in any case, and a value in quotes', () => {
        // docker --env-file keeps quotes as typed
        expect(parseHotelGeos({ TRAVELOKA_HOTEL_GEO_Bandung: "'104299'" }).geos.get('BANDUNG')).toBe('104299');
    });

    it('takes the id out of a whole Traveloka hotel search link', () => {
        const link = 'https://www.traveloka.com/en-id/hotel/search?spec=25-05-2026.26-05-2026.1.1.HOTEL_GEO.10000061.Pattaya.2';
        expect(parseHotelGeos({ TRAVELOKA_HOTEL_GEO_PATTAYA: link }).geos.get('PATTAYA')).toBe('10000061');
    });

    it('leaves out a value that is not a geo id, with a warning naming the variable', () => {
        const { geos, problems } = parseHotelGeos({ TRAVELOKA_HOTEL_GEO_SEOUL: 'Seoul' });
        expect(geos.size).toBe(0);
        expect(problems).toEqual([expect.stringMatching(/^TRAVELOKA_HOTEL_GEO_SEOUL left out: /)]);
    });

    it('counts an empty value as unset', () => {
        expect(parseHotelGeos({ TRAVELOKA_HOTEL_GEO_SEOUL: '' })).toEqual({ geos: new Map(), problems: [] });
    });
});
