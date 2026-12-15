import { randomUUID } from 'node:crypto';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import { ownCandidates } from '@/lib/recommendations/candidates/own';
import { aviasalesCandidates } from '@/lib/recommendations/candidates/aviasales';
import { dealCandidates } from '@/lib/recommendations/candidates/deals';
import { partnerCandidates } from '@/lib/recommendations/candidates/partners';
import { toAffiliateLinks } from '@/lib/recommendations/affiliate';
import { rankPicks } from '@/lib/recommendations/ranking';
import { travelpayoutsConfigured } from '@/lib/recommendations/configured';
import {
    anyTravelokaCampaign, travelokaCampaign, travelokaCampaignOf, type TravelokaCampaign, type TravelokaMarket,
} from '@/lib/recommendations/travelokaMarkets';
import {
    bannerFor, bannersOfSize, type AdSize, type BannerSlot, type PartnerBannerResponse, type SizedBanner,
    type SizedBannerResponse,
} from '@/lib/recommendations/banners';
import { autoBannerFor, autoBannersOfSize } from '@/lib/recommendations/partnerizeBanners';
import { partnerizeBanners } from '@/services/partnerizeBanners.service';
import {
    subIdFor,
    type Candidate, type CandidateRequest, type RecommendationsMarket, type RecommendationsRequest, type RecommendationsResponse,
    type RecommendedPick,
} from '@/lib/recommendations/types';

/**
 * The "Picked for your trip" strip (recommend), the Traveloka banners, and what the price
 * comparison (priceComparison.service.ts) shares with the strip.
 */

/**
 * On once at least one partner program or deal is configured: the strip and the price comparison
 * exist to show partner offers beside CheapestGo's own, and the page already lists its own results.
 */
export function recommenderEnabled(): boolean {
    return travelpayoutsConfigured()
        || anyTravelokaCampaign()
        || Boolean(config.COMFORTPASS_REFERRAL_URL)
        || config.RECOMMENDATION_DEALS.length > 0;
}

/** The candidate as the browser sees it: no id, no facts, and no network. */
export function toPick(c: Candidate): RecommendedPick {
    return {
        kind: c.kind, source: c.source, title: c.title, brand: c.brand,
        price: c.price, target: c.target, sponsored: c.source === 'partner', deal: c.deal ?? null,
        flight: c.flight ?? null,
    };
}

/** The visitor's Traveloka campaign, and the `market` an answer reports it as. */
export function visitorMarket(visitorCountry?: string): { traveloka: TravelokaCampaign | null; market: RecommendationsMarket } {
    const traveloka = travelokaCampaign(visitorCountry);
    return {
        traveloka,
        market: { country: visitorCountry?.trim().toUpperCase() || null, traveloka: traveloka?.market ?? null },
    };
}

function countBySource(items: Array<{ source: string }>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const item of items) out[item.source] = (out[item.source] ?? 0) + 1;
    return out;
}

/**
 * Every candidate the request wants, numbered, its Travelpayouts links converted. One whose link
 * will not convert is left out before anything is ranked, so it never takes a place; Partnerize and
 * direct links were final when the candidate was made. Never calls a hotel or flight supplier: own
 * results come from the page (TGX Scheduling Constraint), partner data from Travelpayouts, the deals
 * set in the env and the partner catalogue. Deals come before the catalogue, so a deal stays ahead
 * of its brand's general link.
 */
export async function gatherCandidates(
    req: CandidateRequest, traveloka: TravelokaCampaign | null,
): Promise<{ candidates: Candidate[]; partnerDropped: number }> {
    const ctx = { traveloka };
    const drafts = [
        ...ownCandidates(req), ...(await aviasalesCandidates(req)),
        ...dealCandidates(req, ctx), ...partnerCandidates(req, ctx),
    ];
    const gathered: Candidate[] = drafts.map((d, i) => ({ ...d, id: `c${i + 1}` }));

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
    return { candidates, partnerDropped };
}

/**
 * POST /api/v2/recommendations: the "Picked for your trip" strip. CheapestGo's own cheapest hotel
 * and flight, the cheapest partner fare, then one partner offer of each other kind, in the order
 * rankPicks gives (ranking.ts).
 *
 * `visitorCountry` is Cloudflare's CF-IPCountry for the request, which picks the visitor's Traveloka
 * campaign (travelokaMarkets.ts).
 */
export async function recommend(req: RecommendationsRequest, visitorCountry?: string): Promise<RecommendationsResponse> {
    const requestId = randomUUID();
    const started = Date.now();
    const { traveloka, market } = visitorMarket(visitorCountry);
    if (!recommenderEnabled()) return { requestId, picks: [], market };

    const { candidates, partnerDropped } = await gatherCandidates(req, traveloka);
    const picks = rankPicks(candidates, req.limit).map(toPick);

    logger.info('[recommendations] served', {
        requestId, surface: req.surface, country: market.country, traveloka: market.traveloka,
        candidates: countBySource(candidates), picks: countBySource(picks), partnerDropped, ms: Date.now() - started,
    });
    return { requestId, picks, market };
}

/**
 * GET /api/v2/recommendations/banner: the Traveloka banner a page's slot shows this visitor, or
 * null. Their country picks the campaign. A TRAVELOKA_BANNER_* banner that names the slot comes
 * first (lib/recommendations/banners.ts); without one, the campaign's own from Partnerize's API
 * (partnerizeBanners.ts). It does not wait on recommenderEnabled(): a banner needs only its
 * campaign and itself.
 */
export async function partnerBanner(slot: BannerSlot, visitorCountry?: string): Promise<PartnerBannerResponse> {
    const { traveloka, market } = visitorMarket(visitorCountry);
    if (!traveloka) return { banner: null, market };
    const set = bannerFor(slot, traveloka, config.TRAVELOKA_BANNERS);
    return { banner: set ?? autoBannerFor(slot, traveloka, await partnerizeBanners()), market };
}

/** At most this many banners of one size go back: enough for a page's slots of that size to differ. */
export const SIZED_BANNER_LIMIT = 5;

/**
 * GET /api/v2/recommendations/banner?size=…: every banner of exactly that IAB size in a Traveloka
 * campaign, TRAVELOKA_BANNER_* ones first and then Partnerize's, newest first; the app's ad slots
 * ask this way (cheapestgo-app-v2 src/features/ads).
 *
 * The campaign is the visitor's, picked by their country, unless the storefront names one:
 * AirangGo asks for `market=KR` and gets the Korean campaign's banners alone, or none while
 * TRAVELOKA_KOREA_CAMREF is unset, never the global campaign's in their place.
 */
export async function sizedBanners(
    size: AdSize, visitorCountry?: string, market?: TravelokaMarket,
): Promise<SizedBannerResponse> {
    const visitor = visitorMarket(visitorCountry);
    const traveloka = market ? travelokaCampaignOf(market) : visitor.traveloka;
    const reported = { country: visitor.market.country, traveloka: traveloka?.market ?? null };
    if (!traveloka) return { banners: [], market: reported };

    const found: SizedBanner[] = [
        ...bannersOfSize(size, traveloka, config.TRAVELOKA_BANNERS),
        ...autoBannersOfSize(size, traveloka, await partnerizeBanners()),
    ];
    const seen = new Set<string>();
    const banners = found.filter(b => !seen.has(b.href) && Boolean(seen.add(b.href))).slice(0, SIZED_BANNER_LIMIT);
    return { banners, market: reported };
}
