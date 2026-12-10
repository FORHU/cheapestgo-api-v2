import { randomUUID } from 'node:crypto';
import { logger } from '@/lib/logger';
import { ownCandidates } from '@/lib/recommendations/candidates/own';
import { aviasalesCandidates } from '@/lib/recommendations/candidates/aviasales';
import { dealCandidates } from '@/lib/recommendations/candidates/deals';
import { partnerCandidates } from '@/lib/recommendations/candidates/partners';
import { toAffiliateLinks } from '@/lib/recommendations/affiliate';
import { rankOffers } from '@/lib/recommendations/compare';
import { recommenderEnabled, toPick, visitorMarket } from '@/services/recommendations.service';
import {
    subIdFor,
    type Candidate, type CompareKind, type CompareRequest, type CompareResponse, type RecommendationsRequest,
} from '@/lib/recommendations/types';

const KIND: Record<CompareRequest['surface'], CompareKind> = { hotel_search: 'hotel', flight_search: 'flight' };

/**
 * POST /api/v2/recommendations/compare: each provider's cheapest offer of the page's kind, ranked
 * by price, and the partners that publish no price as links (rankOffers, compare.ts). Never calls a
 * hotel or flight supplier: own results come from the page (TGX Scheduling Constraint), partner
 * data from Travelpayouts, the deals set in the env and the partner catalogue.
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

    // The builders read a recommendations request: this one wants the page's kind only. Deals come
    // before the catalogue, so a deal stays ahead of its brand's general link.
    const asked: RecommendationsRequest = { ...req, want: [kind] };
    const ctx = { traveloka };
    const drafts = [
        ...ownCandidates(asked), ...(await aviasalesCandidates(asked)),
        ...dealCandidates(asked, ctx), ...partnerCandidates(asked, ctx),
    ];
    const gathered: Candidate[] = drafts.map((d, i) => ({ ...d, id: `c${i + 1}` }));

    // Converted before ranking, so a link that will not convert never takes a row. Partnerize and
    // direct links were final when the candidate was made.
    const travelpayoutsUrls = gathered.flatMap(c =>
        (c.network === 'travelpayouts' && c.target.type === 'external' ? [c.target.url] : []));
    const links = travelpayoutsUrls.length > 0
        ? await toAffiliateLinks(travelpayoutsUrls, subIdFor(req.surface))
        : new Map<string, string>();
    let partnerDropped = 0;
    const candidates = gathered.flatMap((c): Candidate[] => {
        if (c.network !== 'travelpayouts' || c.target.type !== 'external') return [c];
        const url = links.get(c.target.url);
        if (!url) {
            partnerDropped++;
            return [];
        }
        return [{ ...c, target: { type: 'external', url } }];
    });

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
