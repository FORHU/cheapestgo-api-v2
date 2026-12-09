import { randomUUID } from 'node:crypto';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import { cacheGetJson, cacheSetJson, sha256 } from '@/lib/recommendations/cache';
import { ownCandidates } from '@/lib/recommendations/candidates/own';
import { aviasalesCandidates } from '@/lib/recommendations/candidates/aviasales';
import { dealCandidates } from '@/lib/recommendations/candidates/deals';
import { partnerCandidates } from '@/lib/recommendations/candidates/partners';
import { rankWithGrok } from '@/lib/recommendations/grok';
import { rankFallback } from '@/lib/recommendations/fallback';
import { enforceRules } from '@/lib/recommendations/rules';
import { toAffiliateLinks } from '@/lib/recommendations/affiliate';
import { grokConfigured, travelpayoutsConfigured } from '@/lib/recommendations/configured';
import { anyTravelokaCampaign, travelokaCampaign, type TravelokaCampaign } from '@/lib/recommendations/travelokaMarkets';
import { bannerFor, type BannerSlot, type PartnerBannerResponse } from '@/lib/recommendations/banners';
import {
    subIdFor,
    type Candidate, type RankedId, type Ranker, type RecommendationsMarket, type RecommendationsRequest,
    type RecommendationsResponse, type RecommendedPick,
} from '@/lib/recommendations/types';

export const RESPONSE_CACHE_TTL_SECONDS = 600;

/**
 * On once at least one partner program or deal is configured: the recommender exists to show
 * partner offers alongside CheapestGo's own, and the page already lists its own results. Grok is
 * optional.
 */
export function recommenderEnabled(): boolean {
    return travelpayoutsConfigured()
        || anyTravelokaCampaign()
        || Boolean(config.COMFORTPASS_REFERRAL_URL)
        || config.RECOMMENDATION_DEALS.length > 0;
}

/** Grok when it is configured and answers; otherwise the fixed fallback ranking. */
async function rank(
    req: RecommendationsRequest, candidates: Candidate[], requestId: string,
): Promise<{ ranker: Ranker; ranked: RankedId[] }> {
    if (!grokConfigured()) return { ranker: 'fallback', ranked: rankFallback(candidates, req.limit) };
    try {
        return { ranker: 'grok', ranked: await rankWithGrok(req.trip, candidates, req.limit) };
    } catch (err) {
        logger.warn('[recommendations] grok unavailable, using fallback', { requestId, err: String(err) });
        return { ranker: 'fallback', ranked: rankFallback(candidates, req.limit) };
    }
}

// zod emits keys in schema order, so the same request always serialises the same way. The Traveloka
// market is part of the key, because its links differ by campaign: one country's answer is never
// served to another's visitors. The version moves when what an answer depends on changes (v2 added
// `deal`, v3 the market), so no answer made the older way is served.
const responseCacheKey = (req: RecommendationsRequest, traveloka: TravelokaCampaign | null) =>
    `grok:rec:v3:${traveloka?.market ?? 'none'}:${sha256(JSON.stringify(req))}`;

/** The candidate as the browser sees it: no id, no facts, and no network. */
function toPick(c: Candidate, reason: string | null): RecommendedPick {
    return {
        kind: c.kind, source: c.source, title: c.title, brand: c.brand, reason,
        price: c.price, target: c.target, sponsored: c.source === 'partner', deal: c.deal ?? null,
    };
}

function countBySource(items: Array<{ source: string }>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const item of items) out[item.source] = (out[item.source] ?? 0) + 1;
    return out;
}

/** The visitor's Traveloka campaign, and the `market` an answer reports it as. */
function visitorMarket(visitorCountry?: string): { traveloka: TravelokaCampaign | null; market: RecommendationsMarket } {
    const traveloka = travelokaCampaign(visitorCountry);
    return {
        traveloka,
        market: { country: visitorCountry?.trim().toUpperCase() || null, traveloka: traveloka?.market ?? null },
    };
}

/**
 * GET /api/v2/recommendations/banner: the Traveloka banner a page's slot shows this visitor
 * (lib/recommendations/banners.ts), or null. Their country picks the campaign, as for the picks.
 * It does not wait on the recommender being on: a banner needs only its campaign and itself.
 */
export function partnerBanner(slot: BannerSlot, visitorCountry?: string): PartnerBannerResponse {
    const { traveloka, market } = visitorMarket(visitorCountry);
    return { banner: bannerFor(slot, traveloka, config.TRAVELOKA_BANNERS), market };
}

/**
 * Gather → rank → enforce → link. Never calls a hotel or flight supplier: own results come from
 * the page (TGX Scheduling Constraint), partner data from Travelpayouts, the deals set in the env
 * and the partner catalogue. Every part but one partner program or deal is optional: without Grok
 * the fallback ranks, and a program without its keys simply offers no candidates.
 *
 * `visitorCountry` is Cloudflare's CF-IPCountry for the request, which picks the visitor's Traveloka
 * campaign (travelokaMarkets.ts).
 */
export async function recommend(req: RecommendationsRequest, visitorCountry?: string): Promise<RecommendationsResponse> {
    const requestId = randomUUID();
    const started = Date.now();
    const { traveloka, market } = visitorMarket(visitorCountry);
    if (!recommenderEnabled()) return { requestId, ranker: 'disabled', picks: [], market };

    const cacheKey = responseCacheKey(req, traveloka);
    const cached = await cacheGetJson<RecommendationsResponse>(cacheKey);
    if (cached) return { ...cached, requestId, market };

    // Deals before the catalogue: the fallback keeps the first unpriced offer of each kind.
    const ctx = { traveloka };
    const drafts = [
        ...ownCandidates(req), ...(await aviasalesCandidates(req)),
        ...dealCandidates(req, ctx), ...partnerCandidates(req, ctx),
    ];
    const candidates: Candidate[] = drafts.map((d, i) => ({ ...d, id: `c${i + 1}` }));
    if (candidates.length === 0) {
        return { requestId, ranker: grokConfigured() ? 'grok' : 'fallback', picks: [], market };
    }

    const { ranker, ranked } = await rank(req, candidates, requestId);

    const byId = new Map(candidates.map(c => [c.id, c]));
    const chosen = enforceRules(ranked, candidates, req.limit)
        .map(r => ({ candidate: byId.get(r.id)!, reason: r.reason }));

    // Only Travelpayouts links are converted here. Partnerize and direct links were final when the
    // candidate was made.
    const subId = subIdFor(req.surface);
    const travelpayoutsUrls = chosen.flatMap(({ candidate: c }) =>
        c.network === 'travelpayouts' && c.target.type === 'external' ? [c.target.url] : []);
    const links = travelpayoutsUrls.length > 0
        ? await toAffiliateLinks(travelpayoutsUrls, subId)
        : new Map<string, string>();

    const picks: RecommendedPick[] = [];
    let partnerDropped = 0;
    for (const { candidate: c, reason } of chosen) {
        if (c.network !== 'travelpayouts') {
            picks.push(toPick(c, reason));   // CheapestGo's own, or a Partnerize or direct link as built
            continue;
        }
        const affiliate = c.target.type === 'external' ? links.get(c.target.url) : undefined;
        if (!affiliate) {
            partnerDropped++;
            continue;
        }
        picks.push({ ...toPick(c, reason), target: { type: 'external', url: affiliate } });
    }

    const response: RecommendationsResponse = { requestId, ranker, picks, market };
    // A fallback answer is not cached, so the next request tries Grok again.
    if (ranker === 'grok') await cacheSetJson(cacheKey, response, RESPONSE_CACHE_TTL_SECONDS);

    logger.info('[recommendations] served', {
        requestId, surface: req.surface, ranker, country: market.country, traveloka: market.traveloka,
        candidates: countBySource(candidates), picks: countBySource(picks),
        partnerDropped, ms: Date.now() - started,
    });
    return response;
}
