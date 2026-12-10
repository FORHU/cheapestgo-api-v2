import { randomUUID } from 'node:crypto';
import { logger } from '@/lib/logger';
import { rankOffers } from '@/lib/recommendations/compare';
import { gatherCandidates, recommenderEnabled, toPick, visitorMarket } from '@/services/recommendations.service';
import type { CompareKind, CompareRequest, CompareResponse } from '@/lib/recommendations/types';

const KIND: Record<CompareRequest['surface'], CompareKind> = { hotel_search: 'hotel', flight_search: 'flight' };

/**
 * POST /api/v2/recommendations/compare: our cheapest offer of the page's kind and each priced partner
 * offer (every Aviasales fare for the date), ranked by price, and the partners that publish no price as links (rankOffers, compare.ts), from the same
 * candidates as the strip (gatherCandidates, recommendations.service.ts).
 * Spec: cheapestgo-app-v2/docs/superpowers/specs/2026-12-10-price-comparison-design.md
 *
 * `visitorCountry` is Cloudflare's CF-IPCountry for the request, which picks the visitor's Traveloka
 * campaign (travelokaMarkets.ts).
 */
export async function compareOffers(req: CompareRequest, visitorCountry?: string): Promise<CompareResponse> {
    const requestId = randomUUID();
    const started = Date.now();
    const kind = KIND[req.surface];
    const { traveloka, market } = visitorMarket(visitorCountry);
    if (!recommenderEnabled()) return { requestId, kind, offers: [], compare: [], market };

    // Only the page's kind is gathered.
    const { candidates, partnerDropped } = await gatherCandidates({ ...req, want: [kind] }, traveloka);

    const travellers = req.trip.adults + (req.trip.children ?? 0);
    const ranked = rankOffers(candidates, kind, travellers);
    const response: CompareResponse = {
        requestId,
        kind,
        offers:  ranked.offers.map(o => ({ ...toPick(o.candidate), rankPrice: o.rankPrice })),
        compare: ranked.compare.map(toPick),
        market,
    };

    logger.info('[recommendations] comparison served', {
        requestId, surface: req.surface, country: market.country, traveloka: market.traveloka,
        offers: response.offers.length, compare: response.compare.length, partnerDropped, ms: Date.now() - started,
    });
    return response;
}
