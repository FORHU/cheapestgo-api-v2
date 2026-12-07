import type { Candidate, RankedId } from '@/lib/recommendations/types';

/**
 * What every answer obeys, whichever ranker produced it:
 *   1. only ids that are real candidates, each once;
 *   2. no more than `limit`;
 *   3. if the page sent its own results, at least one of them. Partner offers are shown
 *      *alongside* CheapestGo's (spec decision 2), never instead of them. The added pick is the
 *      page's first own result, with no reason because no ranker gave one.
 */
export function enforceRules(ranked: RankedId[], candidates: Candidate[], limit: number): RankedId[] {
    const byId = new Map(candidates.map(c => [c.id, c]));
    const seen = new Set<string>();
    const out: RankedId[] = [];

    for (const r of ranked) {
        if (!byId.has(r.id) || seen.has(r.id)) continue;
        seen.add(r.id);
        out.push(r);
        if (out.length === limit) break;
    }

    const firstOwn = candidates.find(c => c.source === 'cheapestgo');
    const hasOwn = out.some(r => byId.get(r.id)?.source === 'cheapestgo');
    if (firstOwn && !hasOwn) {
        const own: RankedId = { id: firstOwn.id, reason: null };
        if (out.length < limit) out.push(own);
        else out[out.length - 1] = own;
    }

    return out;
}
