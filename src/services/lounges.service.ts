import { getAirportByCode } from '@/lib/airports';
import { logger } from '@/lib/logger';
import { loungePairAirportUrl, sortOutLounges } from '@/lib/lounges/normalize';
import { loungeProvider } from '@/lib/lounges/provider';
import type { AirportLounges, FlightKind, Lounge, LoungeProvider, LoungeSearch, LoungesAnswer } from '@/lib/lounges/types';
import { cacheGetJson, cacheSetJson } from '@/lib/referrals/cache';

/**
 * The "Airport lounges" under the flight results (POST /api/v2/referrals/lounges): for each airport
 * the trip leaves from, the provider's offers a departing traveller can reach (`airports`), and for
 * each airport it lands at, those an arriving one can (`arrivals`), cleaned (safeLounges), cheapest
 * first, and without those only the other kind of flight can reach: a lounge past domestic security
 * is no use on the way abroad, and LoungePair pays only for a pass that gets used.
 *
 * Only airports on our own list (lib/airports.ts) are asked about. This route is public, and
 * LoungePair's terms forbid finding airports by guessing codes, whoever does it with our token.
 *
 * One airport at a time, whichever list it is in, each kept CACHE_TTL_SECONDS (an empty answer too:
 * an airport with no offers is not asked about again for a while), and the same airport asked twice
 * at once makes one call. A provider that fails or takes longer than TIMEOUT_MS gives that airport
 * nothing (logged, not kept); the other airports still answer, and the page never waits on it.
 */
export const TIMEOUT_MS = 5_000;
/**
 * LoungePair lets an answer be kept, and its prices and photos shown, for 15 minutes in all. Ten
 * here, and four in the traveller's browser (app-v2, useLounges.ts): change both together.
 */
export const CACHE_TTL_SECONDS = 10 * 60;

const NONE: LoungesAnswer = { airports: [], arrivals: [], partner: null, mode: null };
const inFlight = new Map<string, Promise<Lounge[]>>();

export async function airportLounges(search: LoungeSearch): Promise<LoungesAnswer> {
    const provider = loungeProvider();
    if (!provider) return NONE;
    const flight = flightKind(search.route);
    const reachable = (l: Lounge) => !flight || !l.serves || l.serves === flight;

    /** One airport's offers that `wanted` keeps and the trip's kind of flight can reach. */
    const answer = async (airport: string, wanted: (l: Lounge) => boolean): Promise<AirportLounges> => {
        const listed = getAirportByCode(airport);
        const lounges = listed ? await loungesAt(provider, airport) : [];
        return {
            airport,
            city: listed?.city ?? null,
            airportUrl: loungePairAirportUrl(airport),
            lounges: lounges.filter(l => wanted(l) && reachable(l)),
        };
    };

    const [airports, arrivals] = await Promise.all([
        Promise.all(search.airports.map(a => answer(a, l => l.access !== 'arrivals'))),
        Promise.all((search.arrivals ?? []).map(a => answer(a, l => l.access !== 'departures'))),
    ]);
    return { airports, arrivals, partner: provider.partner, mode: provider.mode };
}

/** Domestic or international, by the countries of the trip's two ends; null when either is not known. */
function flightKind(route: LoungeSearch['route']): FlightKind | null {
    const from = route && getAirportByCode(route.origin)?.countryCode;
    const to = route && getAirportByCode(route.destination)?.countryCode;
    if (!from || !to) return null;
    return from === to ? 'domestic' : 'international';
}

async function loungesAt(provider: LoungeProvider, airport: string): Promise<Lounge[]> {
    // Made-up lounges are not worth keeping: a change to the mock should show on the next search.
    // v2: lists kept before then hold no other kinds and no arrival lounges.
    const key = provider.mode === 'mock' ? null : `lounges:v2:${provider.partner}:${provider.mode}:${airport}`;
    if (key) {
        const cached = await cacheGetJson<Lounge[]>(key);
        if (cached) return cached;
    }

    const shared = key ? inFlight.get(key) : undefined;
    if (shared) return shared;
    const asking = ask(provider, airport, key);
    if (key) {
        inFlight.set(key, asking);
        void asking.finally(() => inFlight.delete(key));
    }
    return asking;
}

async function ask(provider: LoungeProvider, airport: string, key: string | null): Promise<Lounge[]> {
    const started = Date.now();
    try {
        const answer = await provider.airportLounges(airport, AbortSignal.timeout(TIMEOUT_MS));
        const { lounges } = sortOutLounges(answer.lounges);
        if (key) await cacheSetJson(key, lounges, CACHE_TTL_SECONDS);
        logger.info('[lounges] airport answered', {
            partner: provider.partner, mode: provider.mode, airport, lounges: lounges.length, ms: Date.now() - started,
        });
        return lounges;
    } catch (err) {
        // Not kept: the next search tries again.
        logger.warn('[lounges] airport failed', {
            partner: provider.partner, mode: provider.mode, airport, ms: Date.now() - started,
            err: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        });
        return [];
    }
}

/** For tests. */
export function forgetInFlightLounges(): void {
    inFlight.clear();
}
