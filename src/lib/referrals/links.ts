import { z } from 'zod';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import { cacheGetJson, cacheSetJson, sha256 } from '@/lib/referrals/cache';

/**
 * A "Book on Aviasales" click is counted on the Travelpayouts dashboard only when it goes through a
 * link Travelpayouts made: the Links API turns the fare's Aviasales link into one of its own short
 * links (tp.st/…) under our project (`trs`), Partner ID (`marker`) and a sub id, and its redirect is
 * what records the click. A link that only carries `marker=` goes straight to Aviasales, and the
 * dashboard never sees the click. The old "Picked for your trip" links went through here too.
 *
 * Asked when someone clicks (POST /api/v2/referrals/link, from the "Taking you to Aviasales…" page),
 * not for every offer a search returns: most are never clicked. Kept a week per link.
 */
export const LINKS_ENDPOINT = 'https://api.travelpayouts.com/links/v1/create';
export const LINK_TIMEOUT_MS = 4_000;
export const LINK_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
/** The sub id the flight search page's partner links have always carried, so its statistics carry on. */
export const FLIGHT_SEARCH_SUB_ID = 'grok_flight_search';

const AVIASALES_HOSTS = new Set(['www.aviasales.com', 'aviasales.com']);

/** The link to convert: an https Aviasales search page, with no login in it. Anything else is refused. */
export const ReferralLinkRequest = z.object({
    partner: z.literal('aviasales').default('aviasales'),
    url: z.string().max(4096).refine(isAviasalesFare, 'expected an Aviasales search link'),
});
export type ReferralLinkRequest = z.infer<typeof ReferralLinkRequest>;

export interface ReferralLink {
    url: string;
    /** True when `url` is Travelpayouts' own link, which counts the click; false for the fallback. */
    tracked: boolean;
}

function isAviasalesFare(raw: string): boolean {
    try {
        const url = new URL(raw);
        return url.protocol === 'https:' && !url.username && !url.password
            && AVIASALES_HOSTS.has(url.hostname) && url.pathname.startsWith('/search/');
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
 * Travelpayouts' tracked link for an Aviasales fare link, or, when it cannot be had (the project ID
 * is unset, the Links API refuses, fails or is slow), the fare link with our Partner ID: the click
 * still lands on the fare, it just is not counted on the dashboard. Logged either way.
 */
export async function referralLink(raw: string): Promise<ReferralLink> {
    const { TRAVELPAYOUTS_API_TOKEN: token, TRAVELPAYOUTS_MARKER: marker, TRAVELPAYOUTS_TRS: trs } = config;

    // The partner's own link, as the Links API wants it: whatever marker came with it is ours to set.
    const fare = new URL(raw);
    fare.searchParams.delete('marker');
    const partnerUrl = fare.toString();
    const direct = (): ReferralLink => {
        if (marker) fare.searchParams.set('marker', marker);
        return { url: fare.toString(), tracked: false };
    };

    if (config.REFERRAL_PROVIDER === 'mock') return direct();
    if (!token || !marker || !trs) {
        if (!warned) {
            warned = true;
            logger.warn('[referrals] TRAVELPAYOUTS_TRS, _API_TOKEN or _MARKER is unset: "Book on Aviasales" clicks are not counted on the Travelpayouts dashboard');
        }
        return direct();
    }

    const key = `referrals:link:v1:${sha256(`${partnerUrl}|${FLIGHT_SEARCH_SUB_ID}|${trs}|${marker}`)}`;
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
                links: [{ url: partnerUrl, sub_id: FLIGHT_SEARCH_SUB_ID }],
            }),
            signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
        });
        if (!res.ok) {
            logger.warn('[referrals] links API refused', { status: res.status });
            return direct();
        }
        const parsed = LinksCreated.safeParse(await res.json());
        const link = parsed.success ? parsed.data.result.links[0] : undefined;
        if (!link || link.code !== 'success' || !link.partner_url || !isHttps(link.partner_url)) {
            logger.warn('[referrals] links API did not convert the link', { code: link?.code, message: link?.message });
            return direct();
        }
        await cacheSetJson(key, link.partner_url, LINK_CACHE_TTL_SECONDS);
        return { url: link.partner_url, tracked: true };
    } catch (err) {
        logger.warn('[referrals] links API failed', { err: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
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
