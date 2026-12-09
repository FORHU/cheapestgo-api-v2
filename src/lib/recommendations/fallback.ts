import type { Candidate, RankedId } from '@/lib/recommendations/types';

/**
 * Used when Grok is unavailable. No judgement, just CheapestGo's own promise: the cheapest own
 * hotel, the cheapest own flight, the cheapest priced partner fare, then the first unpriced partner
 * offer of each kind no partner holds yet, in the order gathered. Partners are counted apart from
 * CheapestGo's own, so a partner's hotel and flight searches sit beside the own picks. Deals are
 * gathered before the catalogue, so a deal for the trip's destination wins its kind over the
 * catalogue's general link. No reasons, because nothing reasoned.
 */
export function rankFallback(candidates: Candidate[], limit: number): RankedId[] {
    const cheapest = (match: (c: Candidate) => boolean) =>
        candidates
            .filter(c => match(c) && c.price !== null)
            .sort((a, b) => a.price!.amount - b.price!.amount)[0];

    const chosen: Candidate[] = [];
    for (const c of [
        cheapest(c => c.source === 'cheapestgo' && c.kind === 'hotel'),
        cheapest(c => c.source === 'cheapestgo' && c.kind === 'flight'),
        cheapest(c => c.source === 'partner' && c.kind === 'flight'),
    ]) {
        if (c) chosen.push(c);
    }

    for (const c of candidates) {
        if (c.source !== 'partner' || c.price !== null) continue;   // priced fares were weighed above
        if (chosen.some(p => p.source === 'partner' && p.kind === c.kind)) continue;
        chosen.push(c);
    }

    return chosen.slice(0, limit).map(c => ({ id: c.id, reason: null }));
}
