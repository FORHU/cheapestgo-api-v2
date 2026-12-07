import { PARTNER_CATALOGUE, type PartnerEntry } from '@/lib/recommendations/partnerCatalogue';
import { wants, type CandidateDraft, type RecommendationsRequest } from '@/lib/recommendations/types';

/**
 * One candidate per catalogue entry the request wants and the trip can use. Partner picks from the
 * catalogue carry no price: Travelpayouts offers no price API for these programs (hotels lost
 * theirs when Hotellook closed on 2025-10-20), and ComfortPass publishes none.
 */
export function partnerCandidates(
    req: RecommendationsRequest,
    catalogue: PartnerEntry[] = PARTNER_CATALOGUE,
): CandidateDraft[] {
    const out: CandidateDraft[] = [];
    for (const entry of catalogue) {
        if (!wants(req, entry.kind)) continue;
        const url = entry.buildUrl(req.trip);
        if (!url) continue;
        out.push({
            kind: entry.kind, source: 'partner', network: entry.network, title: entry.brand, brand: entry.brand,
            facts: {}, price: null, target: { type: 'external', url },
        });
    }
    return out;
}
