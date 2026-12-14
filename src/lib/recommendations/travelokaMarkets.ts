import { config } from '@/config';
import type { TravelokaMarket } from '@/lib/recommendations/markets';

export { TRAVELOKA_MARKETS, marketValue, type TravelokaMarket } from '@/lib/recommendations/markets';

/**
 * Traveloka's Partnerize campaigns, one per storefront.
 *
 * A country campaign pays for visitors in its own country, so the visitor's country picks the
 * campaign (the route reads it from Cloudflare's CF-IPCountry header), and its links open that
 * country's storefront. Everyone else goes out under the global campaign, TRAVELOKA_CAMREF, on
 * Traveloka's international site. A country whose camref is unset counts as not approved: its
 * visitors get the global campaign too, and with that unset as well, no Traveloka links at all.
 *
 * The storefronts are Traveloka's own paths. Its pages live at the same paths on each one, which is
 * what the partner catalogue relies on; open the smoke script's links to check a new one by eye.
 */

export interface TravelokaCampaign {
    market: TravelokaMarket;
    /** The storefront's root, without a trailing slash. */
    site:   string;
    camref: string;
}

const COUNTRY_CAMPAIGNS: Array<{ market: Exclude<TravelokaMarket, 'global'>; site: string; camref: () => string | undefined }> = [
    { market: 'ID', site: 'https://www.traveloka.com/en-id', camref: () => config.TRAVELOKA_INDONESIA_CAMREF },
    { market: 'MY', site: 'https://www.traveloka.com/en-my', camref: () => config.TRAVELOKA_MALAYSIA_CAMREF },
    { market: 'KR', site: 'https://www.traveloka.com/ko-kr', camref: () => config.TRAVELOKA_KOREA_CAMREF },
    { market: 'AU', site: 'https://www.traveloka.com/en-au', camref: () => config.TRAVELOKA_AUSTRALIA_CAMREF },
];
const GLOBAL_SITE = 'https://www.traveloka.com/en-en';

/**
 * The campaign for a visitor in `country` (ISO 3166 alpha-2, any case), or null when there is
 * none to use. Cloudflare's XX (unknown) and T1 (Tor), and a request without the header, match no
 * country and so get the global campaign.
 */
export function travelokaCampaign(country: string | undefined): TravelokaCampaign | null {
    const code = country?.trim().toUpperCase();
    const own = COUNTRY_CAMPAIGNS.find(c => c.market === code);
    const ownCamref = own?.camref();
    if (own && ownCamref) return { market: own.market, site: own.site, camref: ownCamref };
    const globalCamref = config.TRAVELOKA_CAMREF;
    return globalCamref ? { market: 'global', site: GLOBAL_SITE, camref: globalCamref } : null;
}

/**
 * One market's own campaign, or null while its camref is unset: never another in its place. For a
 * storefront that has chosen its campaign: AirangGo shows the Korean campaign's banners alone, so
 * with TRAVELOKA_KOREA_CAMREF unset it shows none rather than the global campaign's.
 */
export function travelokaCampaignOf(market: TravelokaMarket): TravelokaCampaign | null {
    if (market === 'global') {
        return config.TRAVELOKA_CAMREF ? { market: 'global', site: GLOBAL_SITE, camref: config.TRAVELOKA_CAMREF } : null;
    }
    const own = COUNTRY_CAMPAIGNS.find(c => c.market === market);
    const camref = own?.camref();
    return own && camref ? { market: own.market, site: own.site, camref } : null;
}

/** Every campaign with a camref: the countries' first, then the global one. */
export function travelokaCampaigns(): TravelokaCampaign[] {
    const out: TravelokaCampaign[] = COUNTRY_CAMPAIGNS.flatMap(c => {
        const camref = c.camref();
        return camref ? [{ market: c.market, site: c.site, camref }] : [];
    });
    if (config.TRAVELOKA_CAMREF) out.push({ market: 'global', site: GLOBAL_SITE, camref: config.TRAVELOKA_CAMREF });
    return out;
}

/** Whether any Traveloka campaign is set, so that some visitor gets Traveloka links. */
export function anyTravelokaCampaign(): boolean {
    return Boolean(config.TRAVELOKA_CAMREF) || COUNTRY_CAMPAIGNS.some(c => Boolean(c.camref()));
}

/** A storefront path's country part: `ko-kr` → `kr`, `en-en` → `en`. */
const STOREFRONT = /^\/[a-z]{2}-([a-z]{2})(?:\/|$)/i;

/**
 * Whether a Traveloka page may go out under `campaign`: it names no storefront, or names the
 * campaign's own in any of its languages (en-kr as well as ko-kr). A page on another country's
 * storefront is that country's offer, which this visitor's campaign does not pay for.
 */
export function opensOn(url: string, campaign: Pick<TravelokaCampaign, 'site'>): boolean {
    const page = STOREFRONT.exec(new URL(url).pathname)?.[1]?.toLowerCase();
    if (!page) return true;
    return page === STOREFRONT.exec(new URL(campaign.site).pathname)?.[1]?.toLowerCase();
}
