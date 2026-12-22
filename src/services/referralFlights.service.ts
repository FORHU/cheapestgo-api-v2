import { logger } from '@/lib/logger';
import { cacheGetJson, cacheSetJson, sha256 } from '@/lib/referrals/cache';
import { cheapestPerFlight, toReferralOffer } from '@/lib/referrals/normalize';
import { referralProvider } from '@/lib/referrals/provider';
import type { ReferralFlightProvider, ReferralFlightSearch, ReferralFlightsAnswer } from '@/lib/referrals/types';

/**
 * The "Recommended Referrals" offers for a flight search (POST /api/v2/referrals/flights): the
 * provider's fares for exactly the search the page sent Duffel, one per flight, cheapest first, each
 * with its referral link.
 *
 * Asked only when someone searches — never in the background. An answer is kept for CACHE_TTL
 * seconds per search, and the same search asked twice at once makes one call. A provider that fails
 * or takes longer than TIMEOUT_MS gives no offers (and is logged): the page hides the section, and
 * the flight offers above it never wait for it.
 */
export const TIMEOUT_MS = 8_000;
export const CACHE_TTL_SECONDS = 10 * 60;

const NONE: ReferralFlightsAnswer = { offers: [], partner: null, mode: null };
const inFlight = new Map<string, Promise<ReferralFlightsAnswer>>();

const cacheKey = (provider: ReferralFlightProvider, search: ReferralFlightSearch) =>
    `referrals:flights:v1:${provider.partner}:${provider.mode}:${sha256(JSON.stringify(search))}`;

export async function referralFlights(search: ReferralFlightSearch): Promise<ReferralFlightsAnswer> {
    const provider = referralProvider();
    if (!provider) return NONE;

    // Made-up fares are not worth keeping: a change to the mock should show on the next search.
    const key = provider.mode === 'mock' ? null : cacheKey(provider, search);
    if (key) {
        const cached = await cacheGetJson<ReferralFlightsAnswer>(key);
        if (cached) return cached;
    }

    const shared = key ? inFlight.get(key) : undefined;
    if (shared) return shared;
    const asking = ask(provider, search, key);
    if (key) {
        inFlight.set(key, asking);
        void asking.finally(() => inFlight.delete(key));
    }
    return asking;
}

async function ask(provider: ReferralFlightProvider, search: ReferralFlightSearch, key: string | null): Promise<ReferralFlightsAnswer> {
    const started = Date.now();
    const route = `${search.origin}-${search.destination} ${search.departureDate}${search.returnDate ? `/${search.returnDate}` : ''}`;
    try {
        const results = await provider.searchFlights(search, AbortSignal.timeout(TIMEOUT_MS));
        const offers = cheapestPerFlight(results).map(r => toReferralOffer(r, search, provider.buildDeepLink(r)));
        const answer: ReferralFlightsAnswer = { offers, partner: provider.partner, mode: provider.mode };
        if (key) await cacheSetJson(key, answer, CACHE_TTL_SECONDS);
        logger.info('[referrals] flights answered', {
            partner: provider.partner, mode: provider.mode, route, fares: results.length, offers: offers.length, ms: Date.now() - started,
        });
        return answer;
    } catch (err) {
        // Not cached: the next search tries again.
        logger.warn('[referrals] flights failed', {
            partner: provider.partner, mode: provider.mode, route, ms: Date.now() - started,
            err: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
            detail: (err as { detail?: unknown })?.detail,
        });
        return { offers: [], partner: provider.partner, mode: provider.mode };
    }
}

/** For tests. */
export function forgetInFlightReferrals(): void {
    inFlight.clear();
}
