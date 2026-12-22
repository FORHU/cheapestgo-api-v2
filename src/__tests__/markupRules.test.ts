import { describe, expect, it } from 'vitest';
import { matchRule, routeOf, specOf, storedSpec, type MarkupRule } from '@/lib/markupRules';

const base: MarkupRule = {
    id: 'r', product: 'flight', brand: null, origin: null, destination: null, rate: 0.05, flatUsd: 2, cap: 0.12,
    startsAt: null, endsAt: null, enabled: true, updatedAt: new Date('2026-12-01T00:00:00Z'),
};
const rule = (over: Partial<MarkupRule>): MarkupRule => ({ ...base, ...over });
const manilaToTokyo = {
    product: 'flight' as const, brand: 'CheapestGo',
    origin: { airport: 'MNL', country: 'PH' }, destination: { airport: 'NRT', country: 'JP' },
    at: new Date('2026-12-22T00:00:00Z'),
};

describe('choosing a markup rule', () => {
    it('picks the most specific rule: airport over country over any', () => {
        const rules = [
            rule({ id: 'any' }),
            rule({ id: 'country', destination: 'JP' }),
            rule({ id: 'airport', destination: 'NRT' }),
        ];
        expect(matchRule(rules, manilaToTokyo)?.id).toBe('airport');
        expect(matchRule(rules.slice(0, 2), manilaToTokyo)?.id).toBe('country');
    });

    it('prefers a rule for this brand over one for both brands', () => {
        const rules = [rule({ id: 'both' }), rule({ id: 'mine', brand: 'CheapestGo' }), rule({ id: 'other', brand: 'AirangGo' })];
        expect(matchRule(rules, manilaToTokyo)?.id).toBe('mine');
        expect(matchRule(rules, { ...manilaToTokyo, brand: 'AirangGo' })?.id).toBe('other');
    });

    it('breaks a tie with the most recently changed rule', () => {
        const rules = [rule({ id: 'old' }), rule({ id: 'new', updatedAt: new Date('2026-12-20T00:00:00Z') })];
        expect(matchRule(rules, manilaToTokyo)?.id).toBe('new');
    });

    it('skips disabled rules, other products, and rules outside their window', () => {
        const rules = [
            rule({ id: 'off', enabled: false }),
            rule({ id: 'hotel', product: 'hotel' }),
            rule({ id: 'later', startsAt: new Date('2027-01-01T00:00:00Z') }),
            rule({ id: 'ended', endsAt: new Date('2026-12-22T00:00:00Z') }),
        ];
        expect(matchRule(rules, manilaToTokyo)).toBeNull();
    });

    it('does not match a route end the booking does not have', () => {
        expect(matchRule([rule({ origin: 'ICN' })], manilaToTokyo)).toBeNull();
        expect(matchRule([rule({ origin: 'KR' })], manilaToTokyo)).toBeNull();
    });
});

describe('a rule’s figures', () => {
    it('are held to the same bounds as the environment settings', () => {
        expect(specOf({ rate: 0.9, flatUsd: 500, cap: 3 })).toEqual({ rate: 0.5, flat: 50, cap: 1 });
        expect(specOf({ rate: -1, flatUsd: Number.NaN, cap: 0.1 })).toEqual({ rate: 0, flat: 0, cap: 0.1 });
    });

    it('come back from a stored quote, and are absent on one priced before rules', () => {
        expect(storedSpec({ markup_rate: '0.05', markup_flat_usd: '1.5', markup_cap: '0.2' })).toEqual({ rate: 0.05, flat: 1.5, cap: 0.2 });
        expect(storedSpec({ markup_rate: null, markup_flat_usd: null, markup_cap: null })).toBeNull();
        expect(storedSpec(null)).toBeNull();
    });

    it('reads the outbound route of a Duffel offer', () => {
        expect(routeOf({ slices: [{ origin: { iata_code: 'MNL', iata_country_code: 'PH' }, destination: { iata_code: 'NRT', iata_country_code: 'JP' } }] }))
            .toEqual({ origin: { airport: 'MNL', country: 'PH' }, destination: { airport: 'NRT', country: 'JP' } });
        expect(routeOf({})).toEqual({ origin: { airport: null, country: null }, destination: { airport: null, country: null } });
    });
});
