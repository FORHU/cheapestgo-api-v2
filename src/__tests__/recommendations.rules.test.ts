import { describe, it, expect } from 'vitest';
import { enforceRules } from '@/lib/recommendations/rules';
import type { Candidate } from '@/lib/recommendations/types';

const c = (id: string, source: Candidate['source']): Candidate => ({
    id, kind: 'hotel', source, network: source === 'cheapestgo' ? null : 'travelpayouts',
    title: id, brand: null, facts: {}, price: null,
    target: source === 'cheapestgo' ? { type: 'hotel', hotelId: id } : { type: 'external', url: `https://partner.example/${id}` },
});
const CANDIDATES = [c('c1', 'cheapestgo'), c('c2', 'partner'), c('c3', 'partner'), c('c4', 'partner')];
const r = (id: string, reason: string | null = 'why') => ({ id, reason });

describe('enforceRules', () => {
    it('drops ids that are not candidates, and repeats', () => {
        expect(enforceRules([r('c9'), r('c1'), r('c1'), r('c2')], CANDIDATES, 4)).toEqual([r('c1'), r('c2')]);
    });

    it('cuts the list at the limit', () => {
        expect(enforceRules([r('c1'), r('c2'), r('c3')], CANDIDATES, 2)).toEqual([r('c1'), r('c2')]);
    });

    it('appends the first own candidate, without a reason, when none was picked and there is room', () => {
        expect(enforceRules([r('c2')], CANDIDATES, 3)).toEqual([r('c2'), r('c1', null)]);
    });

    it('replaces the last pick with the first own candidate when the list is full', () => {
        expect(enforceRules([r('c2'), r('c3'), r('c4')], CANDIDATES, 3)).toEqual([r('c2'), r('c3'), r('c1', null)]);
    });

    it('adds nothing when there are no own candidates', () => {
        expect(enforceRules([r('c2')], CANDIDATES.slice(1), 3)).toEqual([r('c2')]);
    });
});
