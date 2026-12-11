import { placeKey } from '@/lib/recommendations/hotelGeos';
import type { Trip } from '@/lib/recommendations/types';

/**
 * Klook's city ids for its hotel search, by the city's placeKey (hotelGeos.ts).
 *
 * Klook names a place by its own numeric id and does not publish a list. To add a city, search
 * "<city> hotels klook" and take the number from the page's address: klook.com/hotels/city/13-seoul-hotels/
 * and klook.com/destination/c13-seoul/3-hotel/ both say 13. These ids are the same for every visitor
 * and carry no secret, so unlike Traveloka's they live here and not in the env.
 *
 * `country` guards against a namesake: a city of that name in another country gets no id.
 */
const CITIES: ReadonlyMap<string, { id: number; country: string }> = new Map(Object.entries({
    MANILA:          { id: 96,     country: 'PH' },
    MAKATI:          { id: 10908,  country: 'PH' },
    CEBU:            { id: 97,     country: 'PH' },
    CEBU_CITY:       { id: 97,     country: 'PH' },
    BORACAY:         { id: 701053, country: 'PH' },
    DAVAO:           { id: 331,    country: 'PH' },
    DAVAO_CITY:      { id: 331,    country: 'PH' },
    PUERTO_PRINCESA: { id: 88695,  country: 'PH' },
    BAGUIO:          { id: 365498, country: 'PH' },
    SEOUL:           { id: 13,     country: 'KR' },
    BUSAN:           { id: 46,     country: 'KR' },
    JEJU:            { id: 20544,  country: 'KR' },
    TOKYO:           { id: 28,     country: 'JP' },
    OSAKA:           { id: 29,     country: 'JP' },
    BANGKOK:         { id: 4,      country: 'TH' },
    SINGAPORE:       { id: 6,      country: 'SG' },
    HONG_KONG:       { id: 2,      country: 'HK' },
    TAIPEI:          { id: 19,     country: 'TW' },
    KUALA_LUMPUR:    { id: 49,     country: 'MY' },
    BALI:            { id: 8,      country: 'ID' },
    DUBAI:           { id: 78,     country: 'AE' },
}));

/** The destination's Klook city id, or null for a city not listed or its namesake elsewhere. */
export function klookCityId({ city, countryCode }: Trip['destination']): number | null {
    const known = CITIES.get(placeKey(city));
    if (!known || (countryCode && countryCode !== known.country)) return null;
    return known.id;
}
