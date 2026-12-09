import { z } from 'zod';
import { readJsonVariables } from '@/lib/recommendations/deals';
import type { TravelokaCampaign, TravelokaMarket } from '@/lib/recommendations/travelokaMarkets';
import type { RecommendationsMarket } from '@/lib/recommendations/types';

/**
 * Traveloka's banners: creatives from a campaign's Partnerize dashboard, one environment variable
 * each, named TRAVELOKA_BANNER_<NAME>, its value one line of JSON:
 *
 *   TRAVELOKA_BANNER_MY_HOTELS='{"market":"MY","slots":["landing","hotel_search"],"href":"https://prf.hn/click/camref:…/creativeref:…","image":"https://…","width":728,"height":90,"alt":"Traveloka hotel deals"}'
 *
 *   market  the campaign whose dashboard issued it: ID, MY, KR, AU, or global (TRAVELOKA_CAMREF)
 *   slots   the pages it may go on: landing, hotel_search, flight_search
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

const MARKETS = ['ID', 'MY', 'KR', 'AU', 'global'] as const satisfies readonly TravelokaMarket[];

const https = (u: string) => new URL(u).protocol === 'https:';

const BannerSchema = z.object({
    market: z.preprocess(
        v => (typeof v !== 'string' ? v : v.trim().toLowerCase() === 'global' ? 'global' : v.trim().toUpperCase()),
        z.enum(MARKETS),
    ),
    slots:  z.array(z.enum(BANNER_SLOTS)).min(1),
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

/** The camref a Partnerize link names (`/camref:1100lAbc/`), or null for one that names none. */
function camrefOf(href: string): string | null {
    const segment = new URL(href).pathname.split('/').find(s => s.startsWith('camref:'));
    return segment ? segment.slice('camref:'.length) : null;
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
    const found = banners.find(b =>
        b.market === campaign.market
        && b.slots.includes(slot)
        && (camrefOf(b.href) ?? campaign.camref) === campaign.camref,
    );
    return found
        ? { href: found.href, image: { src: found.image, width: found.width, height: found.height, alt: found.alt } }
        : null;
}
