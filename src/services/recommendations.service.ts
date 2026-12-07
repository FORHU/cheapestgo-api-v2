import { randomUUID } from 'node:crypto';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import { cacheGetJson, cacheSetJson, sha256 } from '@/lib/recommendations/cache';
import { ownCandidates } from '@/lib/recommendations/candidates/own';
import { aviasalesCandidates } from '@/lib/recommendations/candidates/aviasales';
import { partnerCandidates } from '@/lib/recommendations/candidates/partners';
import { rankWithGrok } from '@/lib/recommendations/grok';
import { rankFallback } from '@/lib/recommendations/fallback';
import { enforceRules } from '@/lib/recommendations/rules';
import { toAffiliateLinks } from '@/lib/recommendations/affiliate';
import type {
    Candidate, RankedId, Ranker, RecommendationsRequest, RecommendationsResponse, RecommendedPick,
} from '@/lib/recommendations/types';

export const RESPONSE_CACHE_TTL_SECONDS = 600;

export function recommenderEnabled(): boolean {
    return Boolean(
        config.XAI_API_KEY && config.XAI_MODEL
        && config.TRAVELPAYOUTS_API_TOKEN && config.TRAVELPAYOUTS_MARKER && config.TRAVELPAYOUTS_TRS,
    );
}

// zod emits keys in schema order, so the same request always serialises the same way.
const responseCacheKey = (req: RecommendationsRequest) => `grok:rec:v1:${sha256(JSON.stringify(req))}`;

/** The candidate as the browser sees it: no id, no facts, and no network. */
function toPick(c: Candidate, reason: string | null): RecommendedPick {
    return {
        kind: c.kind, source: c.source, title: c.title, brand: c.brand, reason,
        price: c.price, target: c.target, sponsored: c.source === 'partner',
    };
}

function countBySource(items: Array<{ source: string }>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const item of items) out[item.source] = (out[item.source] ?? 0) + 1;
    return out;
}

/**
 * Gather → rank → enforce → link. Never calls a hotel or flight supplier: own results come from
 * the page (TGX Scheduling Constraint), partner data from Travelpayouts and the partner catalogue.
 */
export async function recommend(req: RecommendationsRequest): Promise<RecommendationsResponse> {
    const requestId = randomUUID();
    const started = Date.now();
    if (!recommenderEnabled()) return { requestId, ranker: 'disabled', picks: [] };

    const cacheKey = responseCacheKey(req);
    const cached = await cacheGetJson<RecommendationsResponse>(cacheKey);
    if (cached) return { ...cached, requestId };

    const drafts = [...ownCandidates(req), ...(await aviasalesCandidates(req)), ...partnerCandidates(req)];
    const candidates: Candidate[] = drafts.map((d, i) => ({ ...d, id: `c${i + 1}` }));
    if (candidates.length === 0) return { requestId, ranker: 'grok', picks: [] };

    let ranker: Ranker = 'grok';
    let ranked: RankedId[];
    try {
        ranked = await rankWithGrok(req.trip, candidates, req.limit);
    } catch (err) {
        logger.warn('[recommendations] grok unavailable, using fallback', { requestId, err: String(err) });
        ranker = 'fallback';
        ranked = rankFallback(candidates, req.limit);
    }

    const byId = new Map(candidates.map(c => [c.id, c]));
    const chosen = enforceRules(ranked, candidates, req.limit)
        .map(r => ({ candidate: byId.get(r.id)!, reason: r.reason }));

    // Only Travelpayouts links are converted; a direct program's URL already carries its referral code.
    const subId = `grok_${req.surface}`;
    const travelpayoutsUrls = chosen.flatMap(({ candidate: c }) =>
        c.network === 'travelpayouts' && c.target.type === 'external' ? [c.target.url] : []);
    const links = travelpayoutsUrls.length > 0
        ? await toAffiliateLinks(travelpayoutsUrls, subId)
        : new Map<string, string>();

    const picks: RecommendedPick[] = [];
    let partnerDropped = 0;
    for (const { candidate: c, reason } of chosen) {
        if (c.network !== 'travelpayouts') {
            picks.push(toPick(c, reason));   // CheapestGo's own, or a direct program's referral link
            continue;
        }
        const affiliate = c.target.type === 'external' ? links.get(c.target.url) : undefined;
        if (!affiliate) {
            partnerDropped++;
            continue;
        }
        picks.push({ ...toPick(c, reason), target: { type: 'external', url: affiliate } });
    }

    const response: RecommendationsResponse = { requestId, ranker, picks };
    // A fallback answer is not cached, so the next request tries Grok again.
    if (ranker === 'grok') await cacheSetJson(cacheKey, response, RESPONSE_CACHE_TTL_SECONDS);

    logger.info('[recommendations] served', {
        requestId, surface: req.surface, ranker,
        candidates: countBySource(candidates), picks: countBySource(picks),
        partnerDropped, ms: Date.now() - started,
    });
    return response;
}
