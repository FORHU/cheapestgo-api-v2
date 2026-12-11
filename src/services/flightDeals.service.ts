import { toAffiliateLinks } from '@/lib/recommendations/affiliate';
import { cacheGetJson, cacheSetJson } from '@/lib/recommendations/cache';
import { travelpayoutsJoined } from '@/lib/recommendations/configured';
import { dealOriginFor, feedLocale, fetchFlightDeals, type FlightDeal } from '@/lib/recommendations/flightDeals';
import type { FlightDealsQuery } from '@/lib/recommendations/types';

/** The feed changes its offers about once a day; an hour keeps them fresh enough. */
export const FLIGHT_DEALS_CACHE_TTL_SECONDS = 60 * 60;
/** The Travelpayouts sub id the deals' links earn under, so their sales show apart from the strip's. */
const SUB_ID = 'grok_landing';

type Cached = { originName: string | null; deals: FlightDeal[] };

export type FlightDealsResponse = {
    /** The city the deals leave from, named in the page's language when the feed names it. */
    origin: { iata: string; name: string | null } | null;
    deals:  FlightDeal[];
};

/**
 * GET /api/v2/recommendations/flight-deals: the airlines' special offers from a city (Aviasales,
 * flightDeals.ts), each linking to Aviasales through the Travelpayouts Links API. The page's city,
 * or else the visitor's country's main city by Cloudflare's CF-IPCountry.
 *
 * An answer is kept an hour by city, currency and the feed's language. One whose feed failed, or
 * whose links none converted, is not kept, so the next visitor asks again. A deal whose flight has
 * left is dropped as it is served, cached or not. Nothing is asked while the account has not
 * joined Aviasales (TRAVELPAYOUTS_PROGRAMS): its links would not convert.
 */
export async function flightDeals(query: FlightDealsQuery, visitorCountry?: string): Promise<FlightDealsResponse> {
    if (!travelpayoutsJoined('Aviasales')) return { origin: null, deals: [] };
    const origin = query.origin ?? dealOriginFor(visitorCountry);
    const key = `tp:deals:v1:${origin}:${query.currency}:${feedLocale(query.locale)}`;

    let answer = await cacheGetJson<Cached>(key);
    if (!answer) {
        const fetched = await fetchFlightDeals(origin, query.currency, query.locale);
        if (!fetched) return { origin: { iata: origin, name: null }, deals: [] };
        const links = fetched.deals.length > 0
            ? await toAffiliateLinks(fetched.deals.map(d => d.url), SUB_ID)
            : new Map<string, string>();
        answer = {
            originName: fetched.originName,
            deals: fetched.deals.flatMap(d => {
                const url = links.get(d.url);
                return url ? [{ ...d, url }] : [];
            }),
        };
        if (fetched.deals.length === 0 || answer.deals.length > 0) {
            await cacheSetJson(key, answer, FLIGHT_DEALS_CACHE_TTL_SECONDS);
        }
    }

    const now = Date.now();
    return {
        origin: { iata: origin, name: answer.originName },
        deals:  answer.deals.filter(d => Date.parse(d.departAt) > now),
    };
}
