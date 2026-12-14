import { z } from 'zod';
import { readJsonVariables } from '@/lib/recommendations/deals';
import { TRAVELOKA_MARKETS, marketValue } from '@/lib/recommendations/markets';
import type { TravelokaCampaign } from '@/lib/recommendations/travelokaMarkets';
import type { RecommendationsMarket } from '@/lib/recommendations/types';

/**
 * Traveloka's banners: creatives from a campaign's Partnerize dashboard, one environment variable
 * each, named TRAVELOKA_BANNER_<NAME>, its value one line of JSON:
 *
 *   TRAVELOKA_BANNER_MY_HOTELS='{"market":"MY","slots":["landing","hotel_search"],"href":"https://prf.hn/click/camref:…/creativeref:…","image":"https://…","width":728,"height":90,"alt":"Traveloka hotel deals"}'
 *
 *   market  the campaign whose dashboard issued it: ID, MY, KR, AU, or global (TRAVELOKA_CAMREF)
 *   slots   the pages it may go on, for apps that ask by page (landing, hotel_search,
 *           flight_search). Optional: an app that asks by size (`?size=728x90`, the ad slots)
 *           gets every banner of that size, whatever slots it names
 *   href    the creative's click link, exactly as Partnerize issued it (https://prf.hn/…)
 *   image   the creative's image link, as issued; width and height are the creative's own size,
 *           which reserves its space so the page does not jump while it loads
 *   alt     what the banner says, for screen readers
 *
 * A visitor sees only their own campaign's banners: the visitor's country picks the campaign as it
 * does for the cards (travelokaMarkets.ts). A slot shows the first of them that names it, ordered
 * by `<NAME>` as deals are. Written and read like deals (deals.ts): one line, single quotes, and a
 * banner that does not parse is left out with a warning at boot.
 *
 * Creatives are served as issued: the app shows the image itself, unaltered, with this link.
 */
export const BANNER_ENV_PREFIX = 'TRAVELOKA_BANNER_';

/** The pages a banner can go on. None is offered on checkout, payment, booking, account or admin pages. */
export const BANNER_SLOTS = ['landing', 'hotel_search', 'flight_search'] as const;
export type BannerSlot = (typeof BANNER_SLOTS)[number];

/**
 * The IAB sizes the app's ad slots ask for (cheapestgo-app-v2 src/features/ads/config/ad-sizes.ts;
 * keep the two in step): leaderboard 728×90 and its phone form 320×50, large mobile banner 320×100,
 * billboard 970×250, medium rectangle 300×250 and half page 300×600.
 */
export const AD_SIZES = ['728x90', '320x50', '320x100', '970x250', '300x250', '300x600'] as const;
export type AdSize = (typeof AD_SIZES)[number];

/** A size's width and height in pixels. */
export function dimensionsOf(size: AdSize): { width: number; height: number } {
    const [width, height] = size.split('x').map(Number);
    return { width, height };
}

/** Whether a creative is exactly one of the ad sizes. */
export function isAdSize(width: number, height: number): boolean {
    return AD_SIZES.includes(`${width}x${height}` as AdSize);
}

const https = (u: string) => new URL(u).protocol === 'https:';

const BannerSchema = z.object({
    market: z.preprocess(marketValue, z.enum(TRAVELOKA_MARKETS)),
    slots:  z.array(z.enum(BANNER_SLOTS)).default([]),
    href:   z.string().trim().url().refine(
        u => https(u) && new URL(u).hostname === 'prf.hn',
        'must be the https://prf.hn/ link Partnerize issued',
    ),
    image:  z.string().trim().url().refine(https, 'must be an https link'),
    width:  z.number().int().min(1).max(2000),
    height: z.number().int().min(1).max(2000),
    alt:    z.string().trim().min(1).max(120),
}).strict();   // a misspelt field is an error, not a field quietly ignored

export type Banner = z.output<typeof BannerSchema> & { key: string };

/** Every TRAVELOKA_BANNER_* variable in `env`, parsed; what could not be, as one line each. */
export function parseBanners(env: Record<string, string | undefined>): { banners: Banner[]; problems: string[] } {
    const { values, problems } = readJsonVariables(env, BANNER_ENV_PREFIX, BannerSchema);
    return { banners: values, problems };
}

/** What the page shows: the link, and the image as issued. */
export interface PartnerBanner {
    href:  string;
    image: { src: string; width: number; height: number; alt: string };
}

/** GET /api/v2/recommendations/banner's answer. `market` says whose campaign it is, as on the picks. */
export interface PartnerBannerResponse {
    banner: PartnerBanner | null;
    market: RecommendationsMarket;
}

/**
 * A banner of one size, as GET /api/v2/recommendations/banner?size=… gives it: what the page
 * shows, and which creative it is for the app's ad analytics (the env banner's variable name, or
 * Partnerize's creative id).
 */
export interface SizedBanner extends PartnerBanner {
    creative: string;
}

/** GET /api/v2/recommendations/banner?size=…'s answer: the campaign's banners of that size, newest first. */
export interface SizedBannerResponse {
    banners: SizedBanner[];
    market: RecommendationsMarket;
}

/** The camref a Partnerize link names (`/camref:1100lAbc/`), or null for one that names none. */
function camrefOf(href: string): string | null {
    const segment = new URL(href).pathname.split('/').find(s => s.startsWith('camref:'));
    return segment ? segment.slice('camref:'.length) : null;
}

/** Whether an env banner is `campaign`'s own: its market, and a link that names its camref or none. */
const ownBanner = (b: Banner, campaign: Pick<TravelokaCampaign, 'market' | 'camref'>) =>
    b.market === campaign.market && (camrefOf(b.href) ?? campaign.camref) === campaign.camref;

/**
 * Every banner `campaign` has of exactly `size`, in name order, whatever slots it names: an ad
 * slot asks by size, and its creative must fill the space the page reserved for it.
 */
export function bannersOfSize(
    size: AdSize,
    campaign: Pick<TravelokaCampaign, 'market' | 'camref'> | null,
    banners: readonly Banner[],
): SizedBanner[] {
    if (!campaign) return [];
    const { width, height } = dimensionsOf(size);
    return banners
        .filter(b => ownBanner(b, campaign) && b.width === width && b.height === height)
        .map(b => ({
            href: b.href,
            image: { src: b.image, width: b.width, height: b.height, alt: b.alt },
            creative: b.key,
        }));
}

/**
 * The banner a slot shows a visitor under `campaign`, or null. A banner whose link names another
 * camref is skipped: it was copied from another campaign's dashboard, and a click on it would be
 * paid to that campaign, or to none.
 */
export function bannerFor(
    slot: BannerSlot,
    campaign: Pick<TravelokaCampaign, 'market' | 'camref'> | null,
    banners: readonly Banner[],
): PartnerBanner | null {
    if (!campaign) return null;
    const found = banners.find(b => b.slots.includes(slot) && ownBanner(b, campaign));
    return found
        ? { href: found.href, image: { src: found.image, width: found.width, height: found.height, alt: found.alt } }
        : null;
}
