import { localAreaSuggestions } from '@/lib/geo/hotelAreas';
import { supplierFetch, supplierJson } from '@/lib/observability/suppliers';
import { config } from '@/config';
import { CITY_ALIASES, matchAliasQuery, resolveHotelDbCities } from '@/lib/cityAliases';
import { storedCountryCodes } from '@/lib/geo/territories';
import { COUNTRY_SEARCH_LIST, extractCountryCode } from '@/lib/countries';
import { DestinationsRepository } from '@/repositories/destinations.repository';
import { matchCityEndonym } from '@/lib/cityEndonyms';
import { logger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { MOCK_HOTELS } from '@/lib/hotels/providers/mock/catalog';
import { redis } from '@/lib/redis';

/**
 * Destination autocomplete, ported from v1's `src/lib/server/search.ts`.
 *
 * Not to be confused with the Google Places autocomplete already in
 * HotelsController: this one returns the granularity `rung`, a `bbox`, and a
 * `canonicalCity`, which the search page needs to scope map pins to a city and
 * to run the hotel search against the right destination. See ADR-0006.
 */

// --- Types -------------------------------------------------------------------

/** Where a searched place sits on the granularity ladder (ADR-0006). Area rungs
 *  (country/province/city) resolve to a region; point rungs (district/poi)
 *  resolve to a coordinate plus a radius. */
export type DestinationRung = 'country' | 'province' | 'city' | 'district' | 'poi';

export interface AutocompleteResult {
    /**
     * `hotel` carries the catalogue ID that clients submit with the guest's dates and party.
     *
     * Deliberately NOT `poi`. A landmark or an airport comes back from Mapbox with `rung: 'poi'`
     * and its coordinates, which is everything the search needs, but it is typed `city` here —
     * app-v2 groups the list by `country | city | hotel` and anything else is filtered out of
     * every group and never drawn. Typing them `poi` would hide airports that work today.
     */
    type:           'city' | 'country' | 'hotel';
    rung:           DestinationRung;
    title:          string;
    subtitle:       string;
    countryCode:    string;
    id?:            string;
    code?:          string;
    lat?:           number;
    lng?:           number;
    /** Mapbox bounding box [minLng, minLat, maxLng, maxLat] - sizes a district's search circle. */
    bbox?:          [number, number, number, number];
    /** Original district name when the result is a sub-city area, e.g. "Gangnam District". */
    districtName?:  string;
    /** The canonical city the hotel search actually runs against, e.g. "Seoul" for "Gangnam". */
    canonicalCity?: string;
}

// --- Response cache ----------------------------------------------------------

/**
 * Two tiers and a queue, because a suggestion is asked for far more often than it changes.
 *
 * It was one tier: a `Map` per process, which is a cache only for the person who warmed it.
 * Someone else on another container, or the same person after a deploy, paid full price —
 * and while the coverage query took seventeen seconds, full price was seventeen seconds.
 *
 *  - **L1**, in process, answers without a network hop at all.
 *  - **L2**, Redis, is shared: one traveller's "cebu" warms it for everyone, and it survives
 *    the container being replaced. Already running, already used by the search cache.
 *  - **In flight** holds the one request that is doing the work. Keystrokes arrive in bursts
 *    and a debounce only thins them; without this, five people typing "bor" at once start five
 *    identical geocodes.
 *
 * Nothing here is allowed to fail a request. A Redis that is down costs a lookup later, which
 * is why every call to it is caught and the write is never awaited.
 */
const CACHE_TTL_MS      = 300_000;
const CACHE_TTL_SECONDS = 300;

/** Entries held in one process. Past this the least recently used is dropped. */
const L1_MAX = 500;

const _cache    = new Map<string, { at: number; data: AutocompleteResult[] }>();
const _inflight = new Map<string, Promise<AutocompleteResult[]>>();

/**
 * One key per question, not per spelling of it.
 *
 * Whitespace is collapsed as well as trimmed, so "new  york" and "new york" are one entry
 * rather than two. The locale stays in the key because Mapbox is asked in it and the answers
 * genuinely differ.
 */
function cacheKey(query: string, locale?: string): string {
    return `areas2|${config.HOTEL_PROVIDER ?? 'travelgatex'}|${locale ?? 'en'}|${query.toLowerCase().trim().replace(/\s+/g, ' ')}`;
}

function l1Get(key: string): AutocompleteResult[] | undefined {
    const hit = _cache.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at > CACHE_TTL_MS) {
        _cache.delete(key);
        return undefined;
    }
    // Re-inserting moves it to the end. A Map iterates in insertion order, so the first key is
    // then the least recently used one — which is what makes the eviction below an eviction.
    _cache.delete(key);
    _cache.set(key, hit);
    return hit.data;
}

function l1Set(key: string, data: AutocompleteResult[]): void {
    _cache.delete(key);
    _cache.set(key, { at: Date.now(), data });
    // Was `clear()` at 501 entries, which threw away everything including what was written a
    // moment ago. Each keystroke leaves its own entry — "b", "ba", "bag" on the way to
    // "baguio" — so 500 is reached by roughly a hundred people, and a busy evening spent
    // emptying the cache wholesale.
    while (_cache.size > L1_MAX) {
        const oldest = _cache.keys().next().value;
        if (oldest === undefined) break;
        _cache.delete(oldest);
    }
}

const redisKey = (key: string) => `dest:ac:v2:${key}`;

async function l2Get(key: string): Promise<AutocompleteResult[] | null> {
    try {
        const raw = await redis.get(redisKey(key));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed as AutocompleteResult[] : null;
    } catch {
        // A half-written value, a shape from an older deploy, or no Redis. Ask properly.
        return null;
    }
}

/**
 * Never awaited: a traveller waits for suggestions, not for us to write them down.
 *
 * The try/catch is not only for a rejected write. `setex` can be absent rather than failing —
 * a stubbed client, a half-initialised one — and that throws where a rejected promise would
 * not, taking the suggestion down with it. Not remembering an answer must never cost the
 * answer.
 */
function l2Set(key: string, data: AutocompleteResult[]): void {
    try {
        void Promise.resolve(redis.setex(redisKey(key), CACHE_TTL_SECONDS, JSON.stringify(data)))
            .catch(() => {});
    } catch {
        // Nothing to do and nobody waiting.
    }
}

// --- Mapbox helpers ----------------------------------------------------------

/** Map a Mapbox geocoder place_type to a ladder rung. */
function mapboxTypeToRung(placeType: string): DestinationRung {
    switch (placeType) {
        case 'country':      return 'country';
        case 'region':       return 'province';
        case 'place':        return 'city';
        case 'district':
        case 'locality':
        case 'neighborhood': return 'district';
        case 'poi':
        case 'poi.landmark':
        case 'address':      return 'poi';
        default:             return 'city';
    }
}

/** Map an app locale to a Mapbox geocoder language code. */
function mapboxLang(locale?: string): string {
    switch (locale) {
        case 'ko': return 'ko';
        case 'ja': return 'ja';
        case 'zh': return 'zh-Hans';
        default:   return 'en';
    }
}

function matchCountries(query: string): AutocompleteResult[] {
    const q = query.toLowerCase().trim();
    return COUNTRY_SEARCH_LIST
        .filter(c => c.code.toLowerCase() === q || c.name.toLowerCase().includes(q))
        .sort((a, b) => Number(b.code.toLowerCase() === q) - Number(a.code.toLowerCase() === q))
        .slice(0, 4)
        .map(c => ({
            type:        'country' as const,
            rung:        'country' as const,
            title:       c.name,
            subtitle:    'Country - Browse all hotels',
            countryCode: c.code,
        }));
}

/** Title-case an alias key for display: 'clark freeport' -> 'Clark Freeport'. */
function titleCaseAlias(alias: string): string {
    return alias.replace(/(^|[\s-])([a-z])/g, (_m, sep, ch) => sep + ch.toUpperCase());
}

/**
 * Remap a Mapbox result to its canonical city when the alias dictionary knows
 * it - "Ottavia" to "Rome", "Manhattan" to "New York". Every rung is checked,
 * because Mapbox sometimes classifies a sub-city area as a 'place'.
 */
function resolveAliasedCity(cityName: string, placeName: string, countryCode: string): string | undefined {
    const countryMap = CITY_ALIASES[countryCode];
    if (!countryMap) return undefined;

    const nameLower      = cityName.toLowerCase();
    const placeNameLower = placeName.toLowerCase();

    // Context-aware qualified match: Mapbox strips city qualifiers (returning
    // "Midtown" for "Midtown Miami"), so prefer the longest alias key that both
    // starts with the name and whose qualifier appears in the full place name.
    // That maps "Midtown" in a Miami subtitle to Miami rather than New York.
    const qualifiedKey = Object.keys(countryMap)
        .filter(key => {
            if (!key.startsWith(nameLower + ' ') && !key.startsWith(nameLower + '-')) return false;
            const qualifier = key.slice(nameLower.length + 1);
            return qualifier.length > 0 && placeNameLower.includes(qualifier);
        })
        .sort((a, b) => b.length - a.length)[0];
    if (qualifiedKey) return countryMap[qualifiedKey];

    // Exact match, then longest prefix so "jamaica plain" (Boston) beats the
    // shorter "jamaica" (New York).
    const exactKey = Object.keys(countryMap).find(key => nameLower === key);
    if (exactKey) return countryMap[exactKey];

    const prefixKey = Object.keys(countryMap)
        .filter(key => nameLower.startsWith(key + ' ') || nameLower.startsWith(key + '-'))
        .sort((a, b) => b.length - a.length)[0];
    return prefixKey ? countryMap[prefixKey] : undefined;
}

/**
 * One place, then the properties, then the rest of the places.
 *
 * Properties led this list at first, on the reasoning that typing a hotel's name is the least
 * ambiguous thing a traveller can do. True of "Hilton Tokyo"; false of "new york", a city that
 * thousands of hotels are named after. Three of those hotels took every row the picker draws —
 * Las Vegas, Johor Bahru, Barcelona — and New York itself was in the response and off the end
 * of it. Both clients cut this list to a handful, so the order here decides what exists on a
 * screen, not merely what sits on top of it.
 *
 * Leading with a single place answers the city question without burying the property one. A
 * query matching no place still leads with properties, because there is nothing to lead with.
 */
function placeFirst(places: AutocompleteResult[], hotels: AutocompleteResult[]): AutocompleteResult[] {
    return [...places.slice(0, 1), ...hotels, ...places.slice(1)];
}

export class DestinationsService {
    private repo = new DestinationsRepository();

    private async fetchCitiesFromMapbox(query: string, locale?: string, proximity = '126.9780,37.5665'): Promise<AutocompleteResult[]> {
        const token = config.MAPBOX_TOKEN;
        if (!token) return [];

        // proximity biases toward Asia. The user's language *and* English are
        // requested so non-Latin queries match while `text_en` still gives a
        // resolution-safe canonical name - destination codes, cache keys and
        // hotel_content.city are all English-keyed. types spans the whole ladder
        // except country, which comes from COUNTRY_SEARCH_LIST.
        const lang     = mapboxLang(locale);
        const language = lang === 'en' ? 'en' : `${lang},en`;
        const types    = 'region,place,district,locality,neighborhood,poi';
        const url =
            `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(query)}.json`
            + `?types=${types}&limit=8&language=${language}&proximity=${proximity}&access_token=${token}`;

        try {
            const res = await supplierFetch('mapbox', 'search', url, { signal: AbortSignal.timeout(6000) });
            if (!res.ok) return [];
            const data = await supplierJson(res) as { features?: any[] };

            const mapped: AutocompleteResult[] = (data.features ?? []).map((feature: any) => {
                const cityName  = feature.text_en ?? feature.text ?? '';
                const placeName = feature.place_name ?? '';

                const countryCtx  = (feature.context ?? []).find((c: any) => c.id?.startsWith('country.'));
                const rawCode     = countryCtx?.short_code ?? '';
                const countryCode = rawCode
                    ? String(rawCode).toUpperCase().slice(0, 2)
                    : extractCountryCode(placeName, cityName);

                // Mapbox lists several place types per feature and the first is not always
                // the one the feature actually is. The id's layer prefix is — `place.123` is
                // a place whatever else the array claims — so it wins when the array agrees
                // it is possible. Getting this wrong puts a city on the wrong rung of the
                // granularity ladder and searches it as a district (ADR-0006).
                // A city-state is both at once, and Mapbox says so: Singapore arrives as
                // `place.8905` with place_type ["country","place"]. The id layer deciding alone read
                // that as a plain city and threw the country's own bounds away, leaving a 50 km
                // circle around a 50 km-wide country — Johor Bahru at 17 km, Senai at 33, Batam at
                // 34, none of them culled, because SG is not a territory and all three sit inside
                // its country box too. Country is the coarser fact and the one that keeps bounds.
                const idLayer    = String(feature.id ?? '').split('.')[0];
                const placeTypes: string[] = feature.place_type ?? [];
                const placeType: string = placeTypes.includes('country')
                    ? 'country'
                    : placeTypes.includes(idLayer) ? idLayer : (placeTypes[0] ?? 'place');
                const rung = mapboxTypeToRung(placeType);

                const center: [number, number] | undefined =
                    Array.isArray(feature.center) ? feature.center as [number, number] : undefined;
                const effectiveBbox: [number, number, number, number] | undefined =
                    Array.isArray(feature.bbox) && feature.bbox.length === 4
                        ? feature.bbox as [number, number, number, number]
                        : undefined;

                const aliasedCity = resolveAliasedCity(cityName, placeName, countryCode);

                return {
                    type: 'city' as const,
                    // The rung the place actually is, even when it resolves to a parent city.
                    //
                    // Flattening it to 'city' here threw the extent away: bounding applies only
                    // below the city rung, so Alabang — a locality with its own bbox inside
                    // Muntinlupa — fell back to a 50km radius and returned hotels in Batangas and
                    // Tagaytay. `canonicalCity` already says which inventory to search; the rung
                    // says how much of it to show, and those are different questions.
                    rung,
                    // The district name is shown, not the canonical city - the user
                    // sees what they typed. canonicalCity carries the search target.
                    title:         cityName,
                    subtitle:      placeName,
                    countryCode,
                    id:            feature.id ?? undefined,
                    lat:           center ? center[1] : undefined,
                    lng:           center ? center[0] : undefined,
                    bbox:          effectiveBbox,
                    districtName:  rung === 'district' || aliasedCity ? cityName : undefined,
                    canonicalCity: aliasedCity ?? (rung === 'district' ? (feature.context ?? []).find((c: any) => c.id?.startsWith('place.'))?.text : undefined),
                };
            });

            // Neighbourhoods can share a parent or even a name; keep the picked identity.
            const seen = new Set<string>();
            return mapped.filter(r => {
                const key = r.id || [r.countryCode,r.rung,r.title,r.canonicalCity,r.lat,r.lng].join('|');
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        } catch {
            return [];
        }
    }

    /** Forward-geocode a canonical city to its centre and bounds, scoped to one
     *  country. Alias entries store names only, so query-side alias hits need this
     *  to gain real geometry. */
    private async geocodeCanonicalCity(
        name: string,
        countryCode: string,
    ): Promise<{ lat: number; lng: number; bbox?: [number, number, number, number]; placeName: string } | null> {
        const token = config.MAPBOX_TOKEN;
        if (!token || !name.trim()) return null;
        const country = countryCode ? `&country=${countryCode.toLowerCase()}` : '';
        const url =
            `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(name)}.json`
            + `?types=place,region,locality&limit=1&language=en${country}&access_token=${token}`;
        try {
            const res = await supplierFetch('mapbox', 'search', url, { signal: AbortSignal.timeout(6000) });
            if (!res.ok) return null;
            const feature = ((await supplierJson(res) as { features?: any[] }).features ?? [])[0];
            if (!feature || !Array.isArray(feature.center)) return null;
            return {
                lng:       feature.center[0],
                lat:       feature.center[1],
                bbox:      Array.isArray(feature.bbox) && feature.bbox.length === 4 ? feature.bbox : undefined,
                placeName: feature.place_name ?? name,
            };
        } catch {
            return null;
        }
    }

    /**
     * Suggestions derived from the alias dictionary by matching the user's query,
     * for destinations Mapbox cannot return at all ("Clark" PH resolves to Clark,
     * New Jersey). `covered` maps country code to names Mapbox already produced,
     * so a place that resolved normally is never duplicated.
     */
    private async fetchAliasSuggestions(
        query: string,
        covered: Map<string, string[]>,
    ): Promise<AutocompleteResult[]> {
        // A typo-tolerant guess is wanted only when there is nothing else — `covered` is
        // non-empty exactly when the geocoder returned places, and guessing past a geocoder
        // that answered is how "new york" acquired a suggestion for a town in Davao.
        const matches = matchAliasQuery(query, 3, covered.size === 0).filter(m => {
            const canonical = m.canonicalCity.toLowerCase();
            // Suppress when Mapbox covers this under a slightly different name -
            // "Boracay" vs "Boracay Island". Compared on whole leading words only,
            // so "York" never swallows "New York".
            return !(covered.get(m.countryCode) ?? []).some(name =>
                name === canonical
                || canonical.startsWith(name + ' ')
                || name.startsWith(canonical + ' ')
            );
        });

        // Cap the extra geocodes: an uncached keystroke should not fan out into
        // several Mapbox round-trips.
        const geocoded = await Promise.all(
            matches.slice(0, 2).map(async (m): Promise<AutocompleteResult | null> => {
                const geo = await this.geocodeCanonicalCity(m.canonicalCity, m.countryCode);
                if (!geo) return null;
                const displayName    = titleCaseAlias(m.alias);
                const isSubArea      = displayName.toLowerCase() !== m.canonicalCity.toLowerCase();
                const namesCanonical = geo.placeName.toLowerCase().startsWith(m.canonicalCity.toLowerCase());
                return {
                    type: 'city' as const,
                    // Alias hits search the canonical city's inventory, matching how
                    // Mapbox-side alias remapping is rung'd above.
                    rung: isSubArea ? 'district' as const : 'city' as const,
                    title: displayName,
                    subtitle: isSubArea && !namesCanonical
                        ? `${m.canonicalCity} - ${geo.placeName}`
                        : geo.placeName,
                    countryCode: m.countryCode,
                    lat: isSubArea ? undefined : geo.lat,
                    lng: isSubArea ? undefined : geo.lng,
                    bbox: isSubArea ? undefined : geo.bbox,
                    districtName:  isSubArea ? displayName : undefined,
                    canonicalCity: m.canonicalCity,
                };
            })
        );
        return geocoded.filter((r): r is AutocompleteResult => r !== null);
    }

    /**
     * Which of these destinations we actually have hotels for, keyed by canonical
     * name. ETG stores some localized city names ("Rom", "Athen"), so the canonical
     * name is mapped to its catalog spelling before querying.
     */
    private async filterCitiesWithHotels(
        cities: Array<{
            title: string;
            countryCode: string;
            canonicalCity?: string;
            rung?: DestinationRung;
            bbox?: [number, number, number, number];
        }>,
    ): Promise<Set<string>> {
        if (!cities.length) return new Set();
        try {
            const pairs = cities.map(c => ({
                canonical: (c.canonicalCity ?? c.title).toLowerCase(),
                // A city can be filed under several spellings at once - Seoul is
                // both "Seoul" and "Seúl" - so all of them have to be searched or
                // a city we stock thousands of hotels in reports as uncovered.
                dbCities:  resolveHotelDbCities(c.canonicalCity ?? c.title, c.countryCode)
                    .map(n => n.toLowerCase()),
                country:   c.countryCode.toLowerCase(),
            }));

            const rows    = await this.repo.findCityCoverage([...new Set(pairs.flatMap(p => p.dbCities))]);
            const matched = new Set(rows.map(r => `${r.city}|${r.country}`));

            const result = new Set<string>();
            for (const p of pairs) {
                // Any one spelling having hotels means we cover the city — and a territory's
                // hotels are filed under its parent's code, so Hong Kong's 1,287 are stored
                // CN and matching on HK alone reported the city as uncovered (QA BG-8).
                const codes = storedCountryCodes(p.country);
                if (p.dbCities.some(n => codes.some(cc => matched.has(`${n}|${cc}`)))) result.add(p.canonical);
            }

            // Fall back to a city-only match when nothing matched on country too.
            if (result.size === 0) {
                const cityOnly = new Set(rows.map(r => r.city));
                for (const p of pairs) if (p.dbCities.some(n => cityOnly.has(n))) result.add(p.canonical);
            }

            // An area rung has no catalog row under its own name — Palawan's hotels
            // are filed as El Nido, Coron and Puerto Princesa — so the name check
            // above always calls it uncovered and it sorts below any city that
            // merely resembles the query. Ask geographically instead.
            const areas = cities.filter(c =>
                (c.rung === 'province' || c.rung === 'country') &&
                Array.isArray(c.bbox) &&
                !result.has((c.canonicalCity ?? c.title).toLowerCase())
            );
            if (areas.length) {
                const covered = await Promise.all(
                    areas.map(a => this.repo.areaHasHotels(a.bbox!, a.countryCode).catch(() => false)),
                );
                areas.forEach((a, i) => {
                    if (covered[i]) result.add((a.canonicalCity ?? a.title).toLowerCase());
                });
            }

            return result;
        } catch (err) {
            // Coverage is a ranking signal, not a filter: if the catalog cannot be
            // read, show everything rather than nothing.
            logger.warn({ err, message: '[destinations] coverage lookup failed' });
            return new Set(cities.map(c => (c.canonicalCity ?? c.title).toLowerCase()));
        }
    }

    /**
     * The city a traveller named in its own language, resolved to the one thing everything
     * downstream is keyed on: its English name.
     *
     * Offered ahead of everything else because the geocoder cannot be relied on to find it.
     * Mapbox is queried in English and ranks an exact match on its English index first, so
     * "Milano" returns Milanowek in Poland and Milan is not in the list at all — there is
     * nothing to re-rank, only something to add.
     */
    private async endonymSuggestion(query: string): Promise<AutocompleteResult | null> {
        const hit = matchCityEndonym(query);
        if (!hit) return null;
        const geo = await this.geocodeCanonicalCity(hit.city, hit.countryCode);
        if (!geo) return null;
        return {
            type: 'city' as const,
            rung: 'city' as const,
            title: hit.city,
            subtitle: geo.placeName,
            countryCode: hit.countryCode,
            lat: geo.lat,
            lng: geo.lng,
            bbox: geo.bbox,
            // No canonicalCity and no districtName on purpose: an endonym is the same place
            // under another name, not a sub-area of it. Setting either would frame Rome as a
            // district of Rome and bound the search by a city's bbox, which is tighter than
            // that city's real hotel spread.
        };
    }
    /**
     * Properties by name, from our own catalogue.
     *
     * Not from a supplier: these are the hotels we can price, so a name offered here always
     * leads somewhere. Asking TravelgateX instead would cost a call per keystroke and could
     * suggest a property the catalogue has never heard of.
     *
     * `id` carries the catalogue's `hotel_id` because that is what the clients already read —
     * app-v2 pushes `/property/{d.id}`. A miss is silent: somebody typing a city is not told
     * the hotel lookup failed, and a failure here must not take the places down with it.
     */
    private async fetchHotelSuggestions(query: string): Promise<AutocompleteResult[]> {
        const q = query.trim();
        if (q.length < 3) return [];   // "ho" matches thousands and means nothing
        if (config.HOTEL_PROVIDER === 'mock') {
            const name = q.toLowerCase();
            return MOCK_HOTELS.filter(h => h.name.toLowerCase().includes(name))
                .sort((a, b) => Number(b.name.toLowerCase() === name) - Number(a.name.toLowerCase() === name))
                .slice(0, 4)
                .map(h => ({ type: 'hotel', rung: 'poi', id: h.id, title: h.name,
                    subtitle: `${h.city}, PH`, countryCode: 'PH', lat: h.lat, lng: h.lng }));
        }

        try {
            const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
            const rows = await prisma.$queryRaw<Array<{
                hotel_id: string; name: string; city: string | null; country: string | null;
                lat: number | null; lng: number | null;
            }>>`
                SELECT hotel_id, name, city, country, lat, lng FROM hotel_content
                WHERE delisted_at IS NULL AND name ILIKE ${pattern}
                ORDER BY (LOWER(name) = LOWER(${q})) DESC, review_count DESC NULLS LAST, hotel_id
                LIMIT 4
            `;

            return rows.map(r => ({
                type:        'hotel' as const,
                rung:        'poi' as const,
                title:       r.name,
                subtitle:    [r.city, r.country].filter(Boolean).join(', ') || 'Hotel',
                countryCode: (r.country ?? '').slice(0, 2).toUpperCase(),
                id:          r.hotel_id,
                lat:         r.lat ?? undefined,
                lng:         r.lng ?? undefined,
            }));
        } catch {
            return [];
        }
    }

    private async fetchAutocomplete(query: string, locale?: string, proximity?: string): Promise<AutocompleteResult[]> {
        const [cityResults, endonym, hotelResults] = await Promise.all([
            this.fetchCitiesFromMapbox(query, locale, proximity),
            this.endonymSuggestion(query),
            this.fetchHotelSuggestions(query),
        ]);

        // A city-state is one place, and it was offered twice: "Singapore - Country - Browse all
        // hotels" sat directly above "Singapore - Singapore", one of them capped at 300 rows and
        // the other searching the country's own bounds, with nothing on screen to tell a traveller
        // which they were picking. The geocoded row is the better of the two — it is the only one
        // carrying coordinates and bounds — so the bare list entry gives way to it.
        const geocoded = new Set(
            cityResults.filter(c => c.rung === 'country').map(c => c.countryCode.toUpperCase()),
        );
        const countryResults = matchCountries(query)
            .filter(c => !geocoded.has(c.countryCode.toUpperCase()));

        // Fill gaps in Mapbox's index from the alias dictionary, matched against
        // the raw query rather than Mapbox's output.
        const covered = new Map<string, string[]>();
        for (const c of cityResults) {
            const names = covered.get(c.countryCode) ?? [];
            names.push((c.canonicalCity ?? c.title).toLowerCase());
            // Index the display title too: an alias may collide with the raw Mapbox
            // name even when that result carries a different canonical city.
            if (c.canonicalCity) names.push(c.title.toLowerCase());
            // And the catalogue's own spellings of it. Singapore's inventory is filed "Singapur",
            // so every `… singapore -> Singapur` alias compared unequal to the Mapbox row that
            // already covered it and leaked back in as a separate suggestion — "Cbd Singapore"
            // sat in the list under the real one, pointing at the same coordinates.
            for (const n of resolveHotelDbCities(c.canonicalCity ?? c.title, c.countryCode)) {
                names.push(n.toLowerCase());
            }
            covered.set(c.countryCode, names);
        }
        const aliasResults = await this.fetchAliasSuggestions(query, covered);

        // First, and never twice: Mapbox may also have found the city under its English name.
        const named = (c: AutocompleteResult) => `${c.countryCode}|${(c.canonicalCity ?? c.title).toLowerCase()}`;
        const fromMapbox = new Set([...cityResults, ...aliasResults].map(named));
        const allCities = [
            ...(endonym && !fromMapbox.has(named(endonym)) ? [endonym] : []),
            ...cityResults,
            ...aliasResults,
        ];
        const local = localAreaSuggestions(query);
        if (!allCities.length) return placeFirst([...countryResults, ...local], hotelResults);

        // Destinations we stock sort to the top; the rest still show, below.
        const withHotels = await this.filterCitiesWithHotels(allCities);
        const sorted = [
            ...allCities.filter(c =>  withHotels.has((c.canonicalCity ?? c.title).toLowerCase())),
            ...allCities.filter(c => !withHotels.has((c.canonicalCity ?? c.title).toLowerCase())),
        ];

        const exact = (s: string) => s.toLowerCase() === query.toLowerCase().trim();
        const samePlace = (a: AutocompleteResult, b: AutocompleteResult) => a.rung === b.rung &&
            a.countryCode === b.countryCode && a.title.toLowerCase() === b.title.toLowerCase() &&
            a.lat != null && a.lng != null && b.bbox && a.lat >= b.bbox[1] && a.lat <= b.bbox[3] &&
            a.lng >= b.bbox[0] && a.lng <= b.bbox[2];
        const qualified = query.includes(',') || /^(barangay|brgy\.?|province of|city of)\s/i.test(query);
        if (qualified && local.length) return placeFirst([...countryResults, ...local,
            ...sorted.filter(a => !local.some(b => samePlace(a,b)))], hotelResults);
        const other = sorted.filter(a => !local.some(b => samePlace(a,b)));
        return placeFirst([...countryResults, ...other.filter(a => exact(a.title)), ...local.filter(a => exact(a.title)),
            ...other.filter(a => !exact(a.title)), ...local.filter(a => !exact(a.title))], hotelResults);
    }

    /**
     * Autocomplete destinations. Countries come from the local list; cities from
     * Mapbox, remapped through the alias dictionary and ranked by whether we have
     * hotels there. A query shorter than two characters returns nothing.
     */
    async autocomplete(query: string, locale?: string, near?: { lat: number; lng: number }): Promise<AutocompleteResult[]> {
        if (!query || query.trim().length < 2) return [];

        const proximity = near && `${near.lng.toFixed(2)},${near.lat.toFixed(2)}`;
        const key = `${cacheKey(query, locale)}|${proximity ?? ''}`;

        const local = l1Get(key);
        if (local) return local;

        // Someone is already asking this exact question. Wait on their answer rather than
        // starting a second identical geocode.
        const pending = _inflight.get(key);
        if (pending) return pending;

        const work = (async () => {
            const shared = await l2Get(key);
            if (shared) {
                l1Set(key, shared);
                return shared;
            }

            const data = await this.fetchAutocomplete(query.trim().replace(/\s+/g, ' '), locale, proximity);
            // An empty answer is not stored. Nothing-matched and Mapbox-was-unreachable are
            // the same empty array here, and five minutes of "no such place" bought from one
            // failed call is the more expensive of the two mistakes.
            if (data.length) {
                l1Set(key, data);
                l2Set(key, data);
            }
            return data;
        })();

        _inflight.set(key, work);
        try {
            return await work;
        } finally {
            _inflight.delete(key);
        }
    }
}
