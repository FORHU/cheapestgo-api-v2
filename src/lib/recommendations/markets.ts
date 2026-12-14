/**
 * The markets Traveloka's Partnerize campaigns are kept by: a country's own campaign, or the
 * global one (travelokaMarkets.ts). Apart from that file so that what only names a market (an env
 * banner's schema, a route's query) does not load the config.
 */
export const TRAVELOKA_MARKETS = ['ID', 'MY', 'KR', 'AU', 'global'] as const;
export type TravelokaMarket = (typeof TRAVELOKA_MARKETS)[number];

/** A market as a person writes it: a country code in any case, or `global`. Anything else is returned as given. */
export function marketValue(v: unknown): unknown {
    if (typeof v !== 'string') return v;
    return v.trim().toLowerCase() === 'global' ? 'global' : v.trim().toUpperCase();
}
