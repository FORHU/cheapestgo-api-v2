import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    TRAVELOKA_INDONESIA_CAMREF: '1100lTest' as string | undefined,
    RECOMMENDATION_DEALS: [] as unknown[],
}));
vi.mock('@/config', () => ({ config: cfg }));

import { parseDeals, type Deal } from '@/lib/recommendations/deals';
import { dealCandidates } from '@/lib/recommendations/candidates/deals';
import { RecommendationsRequest } from '@/lib/recommendations/types';

const TOUR_PAGE = 'https://www.traveloka.com/en-id/activities/indonesia/product/nusa-penida-day-trip-1234';
const KLOOK_LINK = 'https://affiliate.klook.com/redirect?aid=1&k_site=https%3A%2F%2Fwww.klook.com%2Factivity%2F1%2F';
const TOUR = {
    brand: 'Traveloka', kind: 'activity', title: 'Nusa Penida day trip', url: TOUR_PAGE,
    cities: ['Bali', 'Denpasar', 'DPS'], ends: '2026-12-31',
};
const json = (deal: Record<string, unknown>) => JSON.stringify(deal);

describe('parseDeals', () => {
    it('reads one deal per RECOMMENDATION_DEAL_<NAME> variable, ordered by name, numbers by value', () => {
        const { deals, problems } = parseDeals({
            RECOMMENDATION_DEAL_10: json({ ...TOUR, title: 'Ten' }),
            RECOMMENDATION_DEAL_2: json({ ...TOUR, title: 'Two' }),
            UNRELATED: 'x',
        });
        expect(problems).toEqual([]);
        expect(deals.map(d => [d.key, d.title])).toEqual([
            ['RECOMMENDATION_DEAL_2', 'Two'],
            ['RECOMMENDATION_DEAL_10', 'Ten'],
        ]);
    });

    it('unwraps a value kept in quotes, as docker --env-file keeps them', () => {
        const { deals, problems } = parseDeals({ RECOMMENDATION_DEAL_TOUR: `'${json(TOUR)}'` });
        expect(problems).toEqual([]);
        expect(deals).toHaveLength(1);
    });

    it('ignores an empty value', () => {
        expect(parseDeals({ RECOMMENDATION_DEAL_TOUR: '  ' })).toEqual({ deals: [], problems: [] });
    });

    it('leaves out a value that is not JSON, naming its variable, and keeps the rest', () => {
        const { deals, problems } = parseDeals({
            RECOMMENDATION_DEAL_BAD: '{brand: Traveloka}',
            RECOMMENDATION_DEAL_TOUR: json(TOUR),
        });
        expect(deals.map(d => d.key)).toEqual(['RECOMMENDATION_DEAL_TOUR']);
        expect(problems).toEqual([expect.stringMatching(/^RECOMMENDATION_DEAL_BAD left out: .*JSON/)]);
    });

    it.each([
        ['a missing title', { ...TOUR, title: undefined }, /title/],
        ['an unknown kind', { ...TOUR, kind: 'cruise' }, /kind/],
        ['a link that is not https', { ...TOUR, url: 'http://www.traveloka.com/en-id/' }, /url/],
        ['a day that does not exist', { ...TOUR, ends: '2026-02-30' }, /ends/],
        ['a misspelt field', { ...TOUR, city: ['Bali'] }, /city/],
        ['a country that is not a 2-letter code', { ...TOUR, countries: ['Indonesia'] }, /countries/],
    ])('leaves out a deal with %s, naming the field', (_, deal, field) => {
        const { deals, problems } = parseDeals({ RECOMMENDATION_DEAL_TOUR: json(deal) });
        expect(deals).toEqual([]);
        expect(problems).toEqual([expect.stringMatching(/^RECOMMENDATION_DEAL_TOUR left out: /)]);
        expect(problems[0]).toMatch(field);
    });

    it('upper-cases country codes', () => {
        const { deals } = parseDeals({
            RECOMMENDATION_DEAL_ESIM: json({ brand: 'Traveloka', kind: 'esim', title: 'Indonesia eSIM', url: TOUR_PAGE, countries: ['id'] }),
        });
        expect(deals[0].countries).toEqual(['ID']);
    });
});

describe('dealCandidates', () => {
    const TODAY = '2026-12-08';
    const deal = (extra: Partial<Deal> = {}): Deal =>
        ({ ...TOUR, key: 'RECOMMENDATION_DEAL_TOUR', ...extra }) as Deal;
    const tripTo = (destination: Record<string, string>, extra: Record<string, unknown> = {}) =>
        RecommendationsRequest.parse({
            surface: 'property',
            trip: { destination, adults: 2, currency: 'USD', locale: 'en' },
            ...extra,
        });
    const bali = (extra: Record<string, unknown> = {}) => tripTo({ city: 'Bali', countryCode: 'ID' }, extra);

    beforeEach(() => {
        cfg.TRAVELOKA_INDONESIA_CAMREF = '1100lTest';
    });

    it("wraps a Traveloka page in the campaign's Partnerize link, its pubref the surface", () => {
        const [c] = dealCandidates(bali(), [deal()], TODAY);
        expect(c).toMatchObject({
            kind: 'activity', source: 'partner', network: 'partnerize',
            title: 'Nusa Penida day trip', brand: 'Traveloka', price: null,
        });
        expect(c.target).toEqual({
            type: 'external',
            url: `https://prf.hn/click/camref:1100lTest/pubref:grok_property/destination:${encodeURIComponent(TOUR_PAGE)}`,
        });
    });

    it('uses any other link exactly as issued', () => {
        const [c] = dealCandidates(bali(), [deal({ brand: 'Klook', url: KLOOK_LINK })], TODAY);
        expect(c).toMatchObject({ network: 'direct', brand: 'Klook', target: { type: 'external', url: KLOOK_LINK } });
    });

    it('leaves out a Traveloka page while the camref is unset, but not a link used as issued', () => {
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        const out = dealCandidates(bali(), [deal(), deal({ brand: 'Klook', url: KLOOK_LINK })], TODAY);
        expect(out.map(c => c.brand)).toEqual(['Klook']);
    });

    it('offers a deal through its last day and not after; one with no end date always', () => {
        expect(dealCandidates(bali(), [deal({ ends: TODAY })], TODAY)).toHaveLength(1);
        expect(dealCandidates(bali(), [deal({ ends: '2026-12-07' })], TODAY)).toEqual([]);
        expect(dealCandidates(bali(), [deal({ ends: undefined })], TODAY)).toHaveLength(1);
    });

    it.each([
        ['its country', { cities: undefined, countries: ['ID'] }, { city: 'Ubud', countryCode: 'ID' }],
        ['its city, in any case', { cities: ['bali'] }, { city: 'Bali' }],
        ['its airport code', { cities: ['DPS'] }, { city: 'Denpasar', iata: 'DPS' }],
        ['anywhere, when the deal names no place', { cities: undefined }, { city: 'Seoul', countryCode: 'KR' }],
    ])('is for a trip to %s', (_, where, destination) => {
        expect(dealCandidates(tripTo(destination), [deal(where as Partial<Deal>)], TODAY)).toHaveLength(1);
    });

    it('is not for a trip elsewhere', () => {
        const seoul = tripTo({ city: 'Seoul', countryCode: 'KR', iata: 'SEL' });
        expect(dealCandidates(seoul, [deal({ countries: ['ID'] })], TODAY)).toEqual([]);
    });

    it('honours what the page wants', () => {
        expect(dealCandidates(bali({ want: ['esim'] }), [deal()], TODAY)).toEqual([]);
    });

    it('carries what the card shows (end date, code, terms) and tells Grok it is a deal', () => {
        const [c] = dealCandidates(bali(), [deal({ code: 'CHEAPGO10', terms: 'Min. spend IDR 500,000' })], TODAY);
        expect(c.deal).toEqual({ endsOn: '2026-12-31', code: 'CHEAPGO10', terms: 'Min. spend IDR 500,000' });
        expect(c.facts).toEqual({ deal: true, promoCode: true });
    });

    it('carries nulls for what a plain tracking link leaves out', () => {
        const [c] = dealCandidates(bali(), [deal({ ends: undefined })], TODAY);
        expect(c.deal).toEqual({ endsOn: null, code: null, terms: null });
        expect(c.facts).toEqual({ deal: true });
    });
});
