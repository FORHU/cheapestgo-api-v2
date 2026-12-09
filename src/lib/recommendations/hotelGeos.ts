import { unquote } from '@/lib/recommendations/deals';

/**
 * Traveloka's geo ids for its hotel search, added through the environment: one variable per city,
 * named TRAVELOKA_HOTEL_GEO_<CITY>, its value the id:
 *
 *   TRAVELOKA_HOTEL_GEO_PATTAYA=10000061
 *
 * Traveloka's hotel search names the place by its own numeric id, not by a city name, and offers
 * affiliates no way to look one up. Search the city on traveloka.com: the id is the number after
 * HOTEL_GEO in the address bar (`spec=…HOTEL_GEO.10000061.Pattaya…`). The whole link may be pasted
 * instead; the id is taken out of it.
 *
 * `<CITY>` is the city as the search page names it, in capitals, words joined by underscores and
 * accents dropped (placeKey: Kuala Lumpur is KUALA_LUMPUR), or its airport code (DPS).
 *
 * Read once, at boot (config.ts). A value with no id in it is left out with a warning, and that
 * city's link opens Traveloka's hotel page instead of a search.
 */
export const HOTEL_GEO_ENV_PREFIX = 'TRAVELOKA_HOTEL_GEO_';

/** 'Kuala Lumpur' → 'KUALA_LUMPUR', 'São Paulo' → 'SAO_PAULO': a city as its variable names it. */
export function placeKey(name: string): string {
    return name.normalize('NFD').replace(/\p{M}/gu, '')   // the accents NFD splits off
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

const GEO_ID  = /^\d{1,12}$/;
const IN_LINK = /HOTEL_GEO\.(\d{1,12})(?!\d)/;

/** Every TRAVELOKA_HOTEL_GEO_* variable in `env`: the geo ids by placeKey, and what was left out. */
export function parseHotelGeos(env: Record<string, string | undefined>): { geos: Map<string, string>; problems: string[] } {
    const geos = new Map<string, string>();
    const problems: string[] = [];
    for (const [key, raw] of Object.entries(env)) {
        if (!key.startsWith(HOTEL_GEO_ENV_PREFIX)) continue;
        const place = placeKey(key.slice(HOTEL_GEO_ENV_PREFIX.length));
        const value = unquote((raw ?? '').trim()).trim();
        if (!place || !value) continue;   // an empty value counts as unset

        const id = GEO_ID.test(value) ? value : value.match(IN_LINK)?.[1];
        if (!id) {
            problems.push(`${key} left out: expected the city's Traveloka geo id, the number after HOTEL_GEO in the link of a Traveloka hotel search there (or that whole link)`);
            continue;
        }
        geos.set(place, id);
    }
    return { geos, problems };
}
