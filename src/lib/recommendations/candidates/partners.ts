import { PARTNER_CATALOGUE, type PartnerEntry } from '@/lib/recommendations/partnerCatalogue';
import { travelpayoutsJoined } from '@/lib/recommendations/configured';
import { partnerizeLink } from '@/lib/recommendations/partnerize';
import { subIdFor, wants, type CandidateDraft, type RecommendationsRequest } from '@/lib/recommendations/types';

/**
 * One candidate per catalogue entry the request wants and the trip can use. Partner picks from the
 * catalogue carry no price: Travelpayouts offers no price API for these programs (hotels lost
 * theirs when Hotellook closed on 2025-10-20), and neither ComfortPass nor Traveloka's Partnerize
 * campaign publishes one. Travelpayouts entries are left out while Travelpayouts is not configured
 * or the account has not joined their program (TRAVELPAYOUTS_PROGRAMS): their links could not be
 * converted, so the ranker would only spend picks on them.
 */
export function partnerCandidates(
    req: RecommendationsRequest,
    catalogue: PartnerEntry[] = PARTNER_CATALOGUE,
): CandidateDraft[] {
    const out: CandidateDraft[] = [];
    for (const entry of catalogue) {
        if (!wants(req, entry.kind)) continue;
        if (entry.network === 'travelpayouts' && !travelpayoutsJoined(entry.brand)) continue;
        const url = linkFor(entry, req);
        if (!url) continue;
        out.push({
            kind: entry.kind, source: 'partner', network: entry.network, title: entry.brand, brand: entry.brand,
            facts: {}, price: null, target: { type: 'external', url },
        });
    }
    return out;
}

/** The entry's URL, already wrapped in its Partnerize tracking link for a Partnerize entry. */
function linkFor(entry: PartnerEntry, req: RecommendationsRequest): string | null {
    const url = entry.buildUrl(req.trip);
    if (!url || entry.network !== 'partnerize') return url;
    const camref = entry.camref();
    return camref ? partnerizeLink(camref, subIdFor(req.surface), url) : null;
}
