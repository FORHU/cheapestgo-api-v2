import { getAirportByCode } from '@/lib/airports';
import { logger } from '@/lib/logger';
import { loungePairAirportUrl, safeLounges } from '@/lib/lounges/normalize';
import { loungeProvider } from '@/lib/lounges/provider';
import type { AirportLounges, Lounge, LoungeProvider, LoungeSearch, LoungesAnswer } from '@/lib/lounges/types';
import { cacheGetJson, cacheSetJson } from '@/lib/referrals/cache';

/**
 * The "Airport lounges" under the flight results (POST /api/v2/referrals/lounges): for each
 * airport the trip leaves from, the provider's lounges, cleaned (safeLounges), cheapest first.
 *
 * One airport at a time, each kept CACHE_TTL_SECONDS (an empty answer too: an airport with no
 * lounges is not asked about again for a while), and the same airport asked twice at once makes
 * one call. A provider that fails or takes longer than TIMEOUT_MS gives that airport no lounges
 * (logged, not kept); the other airports still answer, and the page never waits on it.
 */
export const TIMEOUT_MS = 5_000;
/** Lounges open and close rarely; their "from" prices move slowly. */
export const CACHE_TTL_SECONDS = 6 * 60 * 60;

const NONE: LoungesAnswer = { airports: [], partner: null, mode: null };
const inFlight = new Map<string, Promise<Lounge[]>>();

export async function airportLounges(search: LoungeSearch): Promise<LoungesAnswer> {
    const provider = loungeProvider();
    if (!provider) return NONE;
    const airports = await Promise.all(search.airports.map(async (airport): Promise<AirportLounges> => ({
        airport,
        city: getAirportByCode(airport)?.city ?? null,
        airportUrl: loungePairAirportUrl(airport),
        lounges: await loungesAt(provider, airport),
    })));
    return { airports, partner: provider.partner, mode: provider.mode };
}

async function loungesAt(provider: LoungeProvider, airport: string): Promise<Lounge[]> {
    // Made-up lounges are not worth keeping: a change to the mock should show on the next search.
    const key = provider.mode === 'mock' ? null : `lounges:v1:${provider.partner}:${provider.mode}:${airport}`;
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
        const lounges = safeLounges(await provider.airportLounges(airport, AbortSignal.timeout(TIMEOUT_MS)));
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
