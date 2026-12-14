import { z } from 'zod';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import {
    dimensionsOf, isAdSize, type AdSize, type BannerSlot, type PartnerBanner, type SizedBanner,
} from '@/lib/recommendations/banners';
import type { TravelokaCampaign } from '@/lib/recommendations/travelokaMarkets';

/**
 * Traveloka's banners, read from Partnerize's API instead of typed into TRAVELOKA_BANNER_*
 * variables: every active image banner on each campaign the account has a camref for.
 *
 * Two calls find them. The account's participations name each campaign's id and camref (the camref
 * is what the env holds; the creatives call needs the id), then each campaign's creatives list its
 * banners with their size and dates. A banner is linked and shown through the campaign's camref and
 * its creative id, as Partnerize's own banner code does:
 *
 *   click  https://prf.hn/click/camref:<camref>/creativeref:<creative id>
 *   image  https://creative.prf.hn/source/camref:<camref>/creativeref:<creative id>
 *
 * Two kinds of page ask. An app that asks by page slot (`?slot=`) has wide strips to fill, so it
 * takes landscape banners: a wide one (three times as wide as it is tall or more, such as 728×90)
 * on the search pages, a large one (1200×628) on the landing page, each slot its own shape first
 * and the other when its own has none, the newest of that shape. An app that asks by size
 * (`?size=300x250`, its ad slots) takes banners of exactly that IAB size, whatever their shape, so
 * a creative that is not landscape is kept as well when it is one of the ad sizes (banners.ts
 * AD_SIZES). PARTNERIZE_SKIP_CREATIVES leaves out any creative by its id.
 *
 * API: https://api-docs.partnerize.com/partner/ — HTTP Basic, the application key as the user name
 * and the user API key as the password (Partnerize → Account settings).
 */
const API = 'https://api.partnerize.com';
const TIMEOUT_MS = 8_000;
/** How many pages of one campaign's creatives are read at most. */
const MAX_PAGES = 10;
/** As wide as a TRAVELOKA_BANNER_* banner may be (banners.ts): bigger is a heavy download for a strip. */
const MAX_SIDE = 2000;
const WIDE_RATIO = 3;
const LANDSCAPE_RATIO = 1.5;
const MAX_ALT = 120;

/** `other`: an ad size that is not landscape (300×250, 300×600), shown only to a request by size. */
export type BannerShape = 'wide' | 'large' | 'other';

/** One banner from Partnerize, ready to show; its dates are checked as it is served. */
export type AutoBanner = PartnerBanner & {
    camref:     string;
    creativeId: string;
    shape:      BannerShape;
    /** Epoch ms; null when Partnerize gives no start or no end. */
    startsAt:   number | null;
    endsAt:     number | null;
    /** When it started, or was added: the newest of a shape is shown. */
    addedAt:    number;
};

/** What was found for one campaign, for the smoke script and the log. */
export type CampaignReport = {
    market:     TravelokaCampaign['market'];
    camref:     string;
    campaignId: string | null;
    found:      number;
    kept:       number;
    skipped:    Array<{ creativeId: string; reason: string }>;
};

type Campaign = Pick<TravelokaCampaign, 'market' | 'camref'>;

/** Whether the account's keys and publisher id are set. Empty counts as unset. */
export function partnerizeConfigured(): boolean {
    return Boolean(config.PARTNERIZE_APPLICATION_KEY && config.PARTNERIZE_USER_API_KEY && config.PARTNERIZE_PUBLISHER_ID);
}

const text = z.string().nullish();
const id = z.union([z.string(), z.number()]).transform(String).pipe(z.string().min(1));
const size = z.union([z.number(), z.string()]).nullish()
    .transform(v => (v === null || v === undefined || v === '' ? 0 : Number(v)));

const Creative = z.object({
    creative_id:          id,
    active:               text,
    width:                size,
    height:               size,
    description:          text,
    advertiser_reference: text,
    start_date_time:      text,
    end_date_time:        text,
    created_at:           text,
    creative_items:       z.array(z.object({
        content_type: text,
        img_url:      text,
        filename:     text,
    })).nullish(),
});
type Creative = z.output<typeof Creative>;

/** Partnerize's own date-time, "2026-12-01 00:00:00", read as UTC; empty or unreadable is null. */
function partnerizeTime(value: string | null | undefined): number | null {
    const v = value?.trim();
    if (!v || v.startsWith('0000')) return null;
    const ms = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(v) ? `${v.replace(' ', 'T')}Z` : v);
    return Number.isNaN(ms) ? null : ms;
}

const IMAGE_FILE = /\.(jpe?g|png|gif|webp)$/i;

function isImage(c: Creative): boolean {
    return (c.creative_items ?? []).some(item =>
        item.content_type?.toLowerCase().startsWith('image/')
        || IMAGE_FILE.test(item.filename ?? '')
        || IMAGE_FILE.test((item.img_url ?? '').split('?')[0]));
}

function altOf(c: Creative): string {
    const said = [c.description, c.advertiser_reference].map(v => v?.trim()).find(Boolean);
    return (said ?? 'Traveloka').slice(0, MAX_ALT);
}

/**
 * A campaign's creatives as banners the page slots can show, and the rest with why not. A creative
 * may come bare or wrapped as `{ creative: … }`, as the v1 API wraps them. One that has ended is
 * left out; one that starts later is kept, with its dates.
 */
export function toAutoBanners(
    campaign: Campaign, creatives: unknown[], now: number,
): { banners: AutoBanner[]; skipped: CampaignReport['skipped'] } {
    const banners: AutoBanner[] = [];
    const skipped: CampaignReport['skipped'] = [];
    const leftOut = new Set(config.PARTNERIZE_SKIP_CREATIVES ?? []);

    for (const raw of creatives) {
        const inner = raw && typeof raw === 'object' && 'creative' in raw ? (raw as { creative: unknown }).creative : raw;
        const parsed = Creative.safeParse(inner);
        if (!parsed.success) {
            skipped.push({ creativeId: '?', reason: 'unexpected shape' });
            continue;
        }
        const c = parsed.data;
        const skip = (reason: string) => skipped.push({ creativeId: c.creative_id, reason });
        const { width, height } = c;
        const endsAt = partnerizeTime(c.end_date_time);

        if (leftOut.has(c.creative_id)) { skip('left out by PARTNERIZE_SKIP_CREATIVES'); continue; }
        if (!isImage(c)) { skip('not an image'); continue; }
        if (c.active && c.active.toLowerCase() !== 'y') { skip('inactive'); continue; }
        if (!(width > 0 && height > 0)) { skip('no size'); continue; }
        const landscape = width >= height * LANDSCAPE_RATIO;
        if (!landscape && !isAdSize(width, height)) {
            skip(`neither landscape nor an ad size (${width}×${height})`);
            continue;
        }
        if (width > MAX_SIDE || height > MAX_SIDE) { skip(`too large (${width}×${height})`); continue; }
        if (endsAt !== null && endsAt <= now) { skip(`ended ${new Date(endsAt).toISOString().slice(0, 10)}`); continue; }

        const startsAt = partnerizeTime(c.start_date_time);
        const ref = `camref:${campaign.camref}/creativeref:${c.creative_id}`;
        banners.push({
            camref: campaign.camref,
            creativeId: c.creative_id,
            shape: !landscape ? 'other' : width >= height * WIDE_RATIO ? 'wide' : 'large',
            href: `https://prf.hn/click/${ref}`,
            image: { src: `https://creative.prf.hn/source/${ref}`, width, height, alt: altOf(c) },
            startsAt,
            endsAt,
            addedAt: startsAt ?? partnerizeTime(c.created_at) ?? 0,
        });
    }
    return { banners, skipped };
}

/**
 * The banner a slot shows a visitor under `campaign`, from Partnerize's: one of the campaign's own
 * that is running, of the slot's shape first, the newest of it. Null when there is none.
 */
export function autoBannerFor(
    slot: BannerSlot, campaign: Pick<TravelokaCampaign, 'camref'>, banners: readonly AutoBanner[], now: number = Date.now(),
): PartnerBanner | null {
    const order: BannerShape[] = slot === 'landing' ? ['large', 'wide'] : ['wide', 'large'];
    const running = runningBanners(campaign, banners, now);
    for (const shape of order) {
        const pick = running.find(b => b.shape === shape);
        if (pick) return { href: pick.href, image: pick.image };
    }
    return null;
}

/**
 * Every banner of exactly `size` that `campaign` is running, newest first: what an ad slot of that
 * size can show. The creative's id goes with each, for the app's ad analytics.
 */
export function autoBannersOfSize(
    size: AdSize, campaign: Pick<TravelokaCampaign, 'camref'>, banners: readonly AutoBanner[], now: number = Date.now(),
): SizedBanner[] {
    const { width, height } = dimensionsOf(size);
    return runningBanners(campaign, banners, now)
        .filter(b => b.image.width === width && b.image.height === height)
        .map(b => ({ href: b.href, image: b.image, creative: b.creativeId }));
}

/** The campaign's own banners that have started and not ended, newest first. */
function runningBanners(
    campaign: Pick<TravelokaCampaign, 'camref'>, banners: readonly AutoBanner[], now: number,
): AutoBanner[] {
    return banners
        .filter(b =>
            b.camref === campaign.camref
            && (b.startsAt === null || b.startsAt <= now)
            && (b.endsAt === null || b.endsAt > now))
        .sort((a, b) => b.addedAt - a.addedAt || a.creativeId.localeCompare(b.creativeId));
}

// ── Partnerize's API ────────────────────────────────────────────────────────

class PartnerizeError extends Error {}

async function get(path: string, query: Record<string, string> = {}): Promise<unknown> {
    const url = new URL(path, API);
    for (const [k, v] of Object.entries(query)) url.searchParams.append(k, v);
    const auth = Buffer.from(`${config.PARTNERIZE_APPLICATION_KEY}:${config.PARTNERIZE_USER_API_KEY}`).toString('base64');
    const res = await fetch(url, {
        headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new PartnerizeError(`${url.pathname} answered ${res.status}`);
    return res.json();
}

// The docs' own sample writes two keys with a stray colon ("campaign_id:"), so both spellings are read.
const Info = z.object({ camref: text, tracking_link: text }).partial().nullish();
const Participation = z.object({
    campaign_id:      z.string().optional(),
    'campaign_id:':   z.string().optional(),
    camref:           text,
    campaign_info:    Info,
    'campaign_info:': Info,
});
const Participations = z.object({ data: z.array(z.unknown()) });

/** Each of the account's campaigns' camref, to its campaign id. */
async function campaignIdsByCamref(publisherId: string): Promise<Map<string, string>> {
    const answer = Participations.safeParse(await get(`/v3/partner/${publisherId}/participations`, { 'fields[]': 'camref' }));
    if (!answer.success) throw new PartnerizeError('participations answered in an unexpected shape');
    const out = new Map<string, string>();
    for (const item of answer.data.data) {
        const p = Participation.safeParse(item);
        if (!p.success) continue;
        const info = p.data.campaign_info ?? p.data['campaign_info:'];
        const campaignId = p.data.campaign_id ?? p.data['campaign_id:'];
        const camref = p.data.camref ?? info?.camref ?? /camref:([A-Za-z0-9]+)/.exec(info?.tracking_link ?? '')?.[1];
        if (campaignId && camref) out.set(camref, campaignId);
    }
    return out;
}

const CreativesPage = z.object({
    creatives: z.array(z.unknown()),
    count:     z.coerce.number().optional(),
});

/** Every active creative on a campaign, page by page while Partnerize says there are more. */
async function campaignCreatives(publisherId: string, campaignId: string): Promise<unknown[]> {
    const all: unknown[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
        const query: Record<string, string> = { status: 'y' };
        if (all.length > 0) query.offset = String(all.length);
        const answer = CreativesPage.safeParse(await get(`/user/publisher/${publisherId}/campaign/${campaignId}/creative`, query));
        if (!answer.success) throw new PartnerizeError(`creatives of campaign ${campaignId} answered in an unexpected shape`);
        all.push(...answer.data.creatives);
        const { count } = answer.data;
        if (answer.data.creatives.length === 0 || count === undefined || all.length >= count) break;
    }
    return all;
}

/**
 * Every banner Partnerize has for `campaigns`, and a report on each campaign. A camref that is not
 * one of the account's campaigns is reported and skipped. Null when the keys are unset or any call
 * fails: the caller keeps what it had rather than show a partial set.
 */
export async function fetchPartnerizeBanners(
    campaigns: readonly Campaign[], now: number = Date.now(),
): Promise<{ banners: AutoBanner[]; report: CampaignReport[] } | null> {
    if (!partnerizeConfigured()) return null;
    const publisherId = config.PARTNERIZE_PUBLISHER_ID as string;
    try {
        const ids = await campaignIdsByCamref(publisherId);
        const banners: AutoBanner[] = [];
        const report: CampaignReport[] = [];
        for (const campaign of campaigns) {
            const campaignId = ids.get(campaign.camref) ?? null;
            if (!campaignId) {
                logger.warn('[recommendations] Traveloka camref is not among the Partnerize account\'s campaigns', {
                    market: campaign.market, camref: campaign.camref,
                });
                report.push({ market: campaign.market, camref: campaign.camref, campaignId, found: 0, kept: 0, skipped: [] });
                continue;
            }
            const creatives = await campaignCreatives(publisherId, campaignId);
            const got = toAutoBanners(campaign, creatives, now);
            banners.push(...got.banners);
            report.push({
                market: campaign.market, camref: campaign.camref, campaignId,
                found: creatives.length, kept: got.banners.length, skipped: got.skipped,
            });
        }
        return { banners, report };
    } catch (err) {
        logger.warn('[recommendations] Partnerize banners failed', { err: String(err) });
        return null;
    }
}
