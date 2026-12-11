import type { Candidate, CompareKind, RankPrice } from '@/lib/recommendations/types';

/**
 * Partner brands that publish no price, in the order their links are offered. Put the brand that
 * pays CheapestGo the most first. A brand not listed comes after these, in the order gathered.
 */
export const BRAND_ORDER: readonly string[] = ['Traveloka', 'Klook', 'Booking.com', 'Trip.com'];

/** The most rows and links one answer carries: our cheapest fare and Aviasales' MAX_FARES (aviasales.ts). */
export const MAX_OFFERS = 11;
export const MAX_COMPARE = 4;

export type RankedOffer = { candidate: Candidate; rankPrice: RankPrice };

/** CheapestGo for our own results; the brand for a partner's. */
const providerOf = (c: Candidate): string => (c.source === 'cheapestgo' ? 'CheapestGo' : (c.brand ?? c.title));

const brandRank = (c: Candidate): number => {
    const i = c.brand ? BRAND_ORDER.indexOf(c.brand) : -1;
    return i === -1 ? BRAND_ORDER.length : i;
};

/**
 * The figure an offer is ranked on and shown as, or null when it has none to compare: a hotel by
 * the night, a flight by the traveller. Our own fare is the whole party's total, so it is divided
 * by the travellers; an Aviasales fare (`from`) is already one traveller's.
 */
export function rankPrice(c: Candidate, travellers: number): RankPrice | null {
    if (!c.price) return null;
    const { amount, currency, basis } = c.price;
    if (c.kind === 'hotel') return basis === 'nightly' ? { amount, currency, per: 'night' } : null;
    if (c.kind !== 'flight') return null;
    if (basis === 'total') {
        return { amount: Math.round((amount / Math.max(1, travellers)) * 100) / 100, currency, per: 'traveller' };
    }
    return basis === 'from' ? { amount, currency, per: 'traveller' } : null;
}

/**
 * The price comparison for one kind (spec: 2026-12-10-price-comparison-design.md):
 *   - `offers`: CheapestGo's cheapest priced offer, and every priced partner offer as its own row
 *     (each Aviasales fare for the searched date), cheapest first, CheapestGo's first on a tie;
 *   - `compare`: partners with no price, one link per brand in BRAND_ORDER. The sort is stable, so
 *     a deal (gathered before the catalogue) stays ahead of its brand's general link. A brand that
 *     already has a priced row is not offered again.
 * Candidates of another kind are ignored.
 */
export function rankOffers(
    candidates: Candidate[], kind: CompareKind, travellers: number,
): { offers: RankedOffer[]; compare: Candidate[] } {
    let own: RankedOffer | null = null;
    const priced: RankedOffer[] = [];
    const unpriced: Candidate[] = [];
    for (const c of candidates) {
        if (c.kind !== kind) continue;
        const price = rankPrice(c, travellers);
        if (!price) {
            if (c.source === 'partner') unpriced.push(c);
            continue;
        }
        if (c.source === 'partner') priced.push({ candidate: c, rankPrice: price });
        // The page lists all our own offers already: the comparison needs only the cheapest.
        else if (!own || price.amount < own.rankPrice.amount) own = { candidate: c, rankPrice: price };
    }

    const ownFirst = (o: RankedOffer) => (o.candidate.source === 'cheapestgo' ? 0 : 1);
    const offers = [...(own ? [own] : []), ...priced]
        .sort((a, b) => a.rankPrice.amount - b.rankPrice.amount || ownFirst(a) - ownFirst(b))
        .slice(0, MAX_OFFERS);

    const shown = new Set(offers.map(o => providerOf(o.candidate)));
    const compare: Candidate[] = [];
    for (const c of [...unpriced].sort((a, b) => brandRank(a) - brandRank(b))) {
        if (shown.has(providerOf(c))) continue;
        shown.add(providerOf(c));
        compare.push(c);
    }
    return { offers, compare: compare.slice(0, MAX_COMPARE) };
}
