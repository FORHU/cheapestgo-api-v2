import { logger } from '@/lib/logger';
import { fetchPartnerizeBanners, partnerizeConfigured, type AutoBanner } from '@/lib/recommendations/partnerizeBanners';
import { travelokaCampaigns } from '@/lib/recommendations/travelokaMarkets';

/** Campaigns add and retire banners now and then; a few hours keeps up with them. */
export const PARTNERIZE_REFRESH_MS = 6 * 60 * 60 * 1000;
/** After a failure, how long the last banners stand before Partnerize is asked again. */
export const PARTNERIZE_RETRY_MS = 10 * 60 * 1000;

let kept: { banners: AutoBanner[]; until: number } | null = null;
let asking: Promise<AutoBanner[]> | null = null;

/**
 * Every Traveloka campaign's banners from Partnerize (lib/recommendations/partnerizeBanners.ts),
 * for GET /recommendations/banner. Every visitor gets the same set, and the banner endpoint is
 * asked on every page that has a slot, so the set is kept in the process for PARTNERIZE_REFRESH_MS.
 * Only the first fetch keeps visitors waiting (sharing it); after that, an expired set is still
 * served while the next one is fetched behind it. When Partnerize fails the last set stands (none,
 * the first time) and it is asked again after PARTNERIZE_RETRY_MS. Nothing is asked without the
 * Partnerize keys or a Traveloka camref.
 */
export async function partnerizeBanners(): Promise<AutoBanner[]> {
    if (!partnerizeConfigured()) return [];
    if (kept && kept.until > Date.now()) return kept.banners;
    asking ??= refresh().finally(() => { asking = null; });
    return kept ? kept.banners : asking;
}

/** Never rejects: it may run behind a visitor's answer, with no one to catch it. */
async function refresh(): Promise<AutoBanner[]> {
    const campaigns = travelokaCampaigns();
    const now = Date.now();
    if (campaigns.length === 0) {
        kept = { banners: [], until: now + PARTNERIZE_REFRESH_MS };
        return [];
    }
    const got = await fetchPartnerizeBanners(campaigns, now).catch((err: unknown) => {
        logger.warn('[recommendations] Partnerize banners failed', { err: String(err) });
        return null;
    });
    if (!got) {
        kept = { banners: kept?.banners ?? [], until: now + PARTNERIZE_RETRY_MS };
        return kept.banners;
    }
    logger.info('[recommendations] Partnerize banners refreshed', {
        campaigns: got.report.map(r => ({ market: r.market, found: r.found, kept: r.kept })),
    });
    kept = { banners: got.banners, until: now + PARTNERIZE_REFRESH_MS };
    return got.banners;
}

/** Forgets the kept set: for tests. */
export function resetPartnerizeBanners(): void {
    kept = null;
    asking = null;
}
