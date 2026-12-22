import { z } from 'zod';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import { cacheGetJson, cacheSetJson, sha256 } from '@/lib/referrals/cache';

/**
 * A referral click is counted on the Travelpayouts dashboard only when it goes through a link
 * Travelpayouts made: the Links API turns the partner's own link into one of its short links
 * (tp.st/…) under our project (`trs`), Partner ID (`marker`) and a sub id, and its redirect is what
 * records the click. An Aviasales link that only carries `marker=` goes straight to Aviasales and
 * the dashboard never sees the click; a plain Klook link carries nothing of ours at all, so a
 * booking made through it is not credited.
 *
 * Asked when someone clicks (POST /api/v2/referrals/link, from the "Taking you to …" page), not for
 * every offer a page shows: most are never clicked. Kept a week per link and sub id.
 */
export const LINKS_ENDPOINT = 'https://api.travelpayouts.com/links/v1/create';
export const LINK_TIMEOUT_MS = 4_000;
export const LINK_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
/** The sub id the flight search page's partner links have always carried, so its statistics carry on. */
export const FLIGHT_SEARCH_SUB_ID = 'grok_flight_search';

/**
 * Each partner's own pages: the only links converted, so this cannot be used to make Travelpayouts
 * links to anywhere else. Aviasales: a fare's search page. Klook: the pages the hotel search's
 * Klook menu and section open (app-v2 features/referrals/lib/klook.ts) — its hotel search, its site
 * search, a city's own pages, its airport transfers — and its home page, for a search with no city.
 */
const PARTNER_PAGES = {
    aviasales: { hosts: ['www.aviasales.com', 'aviasales.com'], paths: /^\/search\// },
    klook: {
        hosts: ['www.klook.com', 'klook.com'],
        paths: /^\/(?:$|hotels\/|search\/result\/|destination\/|airport-transfers\/)/,
    },
} as const;
export type LinkPartner = keyof typeof PARTNER_PAGES;

/** Where on our pages the click was made; the sub id it is filed under says so (`referralSubId`). */
export const ReferralPlacement = z.enum(['map_menu', 'list_section']);
export type ReferralPlacement = z.infer<typeof ReferralPlacement>;

/** The link to convert: https, on one of its partner's own pages, with no login in it. Anything else is refused. */
export const ReferralLinkRequest = z.object({
    partner:   z.enum(['aviasales', 'klook']).default('aviasales'),
    url:       z.string().max(4096),
    placement: ReferralPlacement.optional(),
}).refine(r => isPartnerPage(r.partner, r.url), { message: "expected a link to one of the partner's own pages", path: ['url'] });
export type ReferralLinkRequest = z.infer<typeof ReferralLinkRequest>;

export interface ReferralLink {
    url: string;
    /** True when `url` is Travelpayouts' own link, which counts the click; false for the fallback. */
    tracked: boolean;
}

/**
 * The sub id a click is filed under on the Travelpayouts dashboard. Fixed here, never taken from
 * the request: Aviasales keeps the one its statistics have always had; Klook's says where on the
 * hotel search the click was made.
 */
export function referralSubId(partner: LinkPartner, placement?: ReferralPlacement): string {
    if (partner === 'aviasales') return FLIGHT_SEARCH_SUB_ID;
    if (placement === 'map_menu') return 'hotel_map_klook';
    if (placement === 'list_section') return 'hotel_list_klook';
    return 'hotel_klook';
}

function isPartnerPage(partner: LinkPartner, raw: string): boolean {
    try {
        const url = new URL(raw);
        const page = PARTNER_PAGES[partner];
        return url.protocol === 'https:' && !url.username && !url.password
            && (page.hosts as readonly string[]).includes(url.hostname) && page.paths.test(url.pathname);
    } catch {
        return false;
    }
}

const LinksCreated = z.object({
    result: z.object({
        links: z.array(z.object({ code: z.string(), partner_url: z.string().nullish(), message: z.string().nullish() })),
    }),
});

let warned = false;

/**
 * Travelpayouts' tracked link for a partner's link, or, when it cannot be had (the project ID is
 * unset, the Links API refuses, fails or is slow), the partner's own link: Aviasales' with our
 * Partner ID, Klook's as it is. The click still lands on the partner; it just is not counted.
 * Logged either way.
 */
export async function referralLink(
    raw: string,
    { partner = 'aviasales', placement }: { partner?: LinkPartner; placement?: ReferralPlacement } = {},
): Promise<ReferralLink> {
    const { TRAVELPAYOUTS_API_TOKEN: token, TRAVELPAYOUTS_MARKER: marker, TRAVELPAYOUTS_TRS: trs } = config;
    const subId = referralSubId(partner, placement);

    // The partner's own link, as the Links API wants it: whatever marker came with it is ours to set.
    const page = new URL(raw);
    page.searchParams.delete('marker');
    const partnerUrl = page.toString();
    // Aviasales reads our Partner ID off its own link; Klook has nothing like it.
    const direct = (): ReferralLink => {
        if (partner === 'aviasales' && marker) page.searchParams.set('marker', marker);
        return { url: page.toString(), tracked: false };
    };

    if (config.REFERRAL_PROVIDER === 'mock') return direct();
    if (!token || !marker || !trs) {
        if (!warned) {
            warned = true;
            logger.warn('[referrals] TRAVELPAYOUTS_TRS, _API_TOKEN or _MARKER is unset: referral clicks are not counted on the Travelpayouts dashboard');
        }
        return direct();
    }

    const key = `referrals:link:v1:${sha256(`${partnerUrl}|${subId}|${trs}|${marker}`)}`;
    const cached = await cacheGetJson<string>(key);
    if (cached) return { url: cached, tracked: true };

    try {
        const res = await fetch(LINKS_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Access-Token': token },
            body: JSON.stringify({
                trs: Number(trs),
                marker: Number(marker),
                shorten: true,
                links: [{ url: partnerUrl, sub_id: subId }],
            }),
            signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
        });
        if (!res.ok) {
            logger.warn('[referrals] links API refused', { partner, status: res.status });
            return direct();
        }
        const parsed = LinksCreated.safeParse(await res.json());
        const link = parsed.success ? parsed.data.result.links[0] : undefined;
        if (!link || link.code !== 'success' || !link.partner_url || !isHttps(link.partner_url)) {
            logger.warn('[referrals] links API did not convert the link', { partner, code: link?.code, message: link?.message });
            return direct();
        }
        await cacheSetJson(key, link.partner_url, LINK_CACHE_TTL_SECONDS);
        return { url: link.partner_url, tracked: true };
    } catch (err) {
        logger.warn('[referrals] links API failed', { partner, err: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
        return direct();
    }
}

function isHttps(raw: string): boolean {
    try {
        return new URL(raw).protocol === 'https:';
    } catch {
        return false;
    }
}

/** For tests. */
export function resetReferralLinkWarnings(): void {
    warned = false;
}
