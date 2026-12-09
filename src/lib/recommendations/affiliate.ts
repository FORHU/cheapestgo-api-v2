import { z } from 'zod';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import { cacheGetJson, cacheSetJson, sha256 } from '@/lib/recommendations/cache';

const ENDPOINT   = 'https://api.travelpayouts.com/links/v1/create';
const TIMEOUT_MS = 4_000;
export const LINK_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;

const linkCacheKey = (url: string, subId: string) => `tp:link:v1:${sha256(`${url}|${subId}`)}`;

const LinksCreated = z.object({
    result: z.object({
        links: z.array(z.object({ url: z.string(), code: z.string(), partner_url: z.string().nullish() })),
    }),
});

/**
 * Travelpayouts partner URL → affiliate URL, for every URL that converted. A URL missing from the
 * map did not convert (the brand is not on Travelpayouts, or the account has not joined its
 * program), and the caller drops that pick rather than show a link that earns nothing. Direct
 * programs' URLs never come here.
 */
export async function toAffiliateLinks(urls: string[], subId: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const misses: string[] = [];
    for (const url of new Set(urls)) {
        const cached = await cacheGetJson<string>(linkCacheKey(url, subId));
        if (cached) out.set(url, cached);
        else misses.push(url);
    }
    if (misses.length === 0) return out;

    try {
        const res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Access-Token': config.TRAVELPAYOUTS_API_TOKEN ?? '' },
            body: JSON.stringify({
                trs: Number(config.TRAVELPAYOUTS_TRS),
                marker: Number(config.TRAVELPAYOUTS_MARKER),
                shorten: true,
                links: misses.map(url => ({ url, sub_id: subId })),
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) {
            logger.warn('[recommendations] links API refused', { status: res.status });
            return out;
        }
        const parsed = LinksCreated.safeParse(await res.json());
        // Results are matched to requests by position, so a reply of another length cannot be trusted.
        if (!parsed.success || parsed.data.result.links.length !== misses.length) {
            logger.warn('[recommendations] links API answered in an unexpected shape');
            return out;
        }
        parsed.data.result.links.forEach((link, i) => {
            const url = misses[i];
            if (link.code === 'success' && link.partner_url) {
                out.set(url, link.partner_url);
                void cacheSetJson(linkCacheKey(url, subId), link.partner_url, LINK_CACHE_TTL_SECONDS);
            } else {
                logger.info('[recommendations] partner link not converted', { url, code: link.code });
            }
        });
    } catch (err) {
        logger.warn('[recommendations] links API failed', { err: String(err) });
    }
    return out;
}
