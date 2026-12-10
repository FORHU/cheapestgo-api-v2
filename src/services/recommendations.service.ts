import { config } from '@/config';
import { travelpayoutsConfigured } from '@/lib/recommendations/configured';
import { anyTravelokaCampaign, travelokaCampaign, type TravelokaCampaign } from '@/lib/recommendations/travelokaMarkets';
import { bannerFor, type BannerSlot, type PartnerBannerResponse } from '@/lib/recommendations/banners';
import type { Candidate, RecommendationsMarket, RecommendedPick } from '@/lib/recommendations/types';

/**
 * What the price comparison (priceComparison.service.ts) and the Traveloka banners share.
 */

/**
 * On once at least one partner program or deal is configured: the price comparison exists to show
 * partner offers beside CheapestGo's own, and the page already lists its own results.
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

/**
 * GET /api/v2/recommendations/banner: the Traveloka banner a page's slot shows this visitor
 * (lib/recommendations/banners.ts), or null. Their country picks the campaign. It does not wait on
 * recommenderEnabled(): a banner needs only its campaign and itself.
 */
export function partnerBanner(slot: BannerSlot, visitorCountry?: string): PartnerBannerResponse {
    const { traveloka, market } = visitorMarket(visitorCountry);
    return { banner: bannerFor(slot, traveloka, config.TRAVELOKA_BANNERS), market };
}
