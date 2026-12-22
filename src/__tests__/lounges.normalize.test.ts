import { describe, it, expect } from 'vitest';
import { loungePairAirportUrl, safeLounges, sortOutLounges } from '@/lib/lounges/normalize';
import { LoungeSearch, type Lounge } from '@/lib/lounges/types';

/**
 * Whatever a lounge provider answers, only what is safe to put on our page gets there: a lounge
 * opens a LoungePair page and nothing else, carries no one else's tag, and shows an https image.
 */

const lounge = (over: Partial<Lounge> = {}): Lounge => ({
    id: 'l1',
    name: 'Garden Lounge',
    kind: 'lounge',
    terminal: 'Terminal 3',
    location: 'Airside, level 4',
    image: 'https://images.loungepair.com/l1.jpg',
    price: { amount: 30, currency: 'USD' },
    serves: null,
    access: 'departures',
    url: 'https://www.loungepair.com/at/MNL/garden-lounge/',
    ...over,
});

describe('LoungeSearch', () => {
    it('upper-cases the codes, drops repeats and keeps the order', () => {
        expect(LoungeSearch.parse({ airports: ['mnl', 'ICN', 'MNL'] })).toEqual({ airports: ['MNL', 'ICN'] });
    });

    it.each([
        ['no airports', { airports: [] }],
        ['five airports', { airports: ['MNL', 'ICN', 'NRT', 'KIX', 'SIN'] }],
        ['a city name', { airports: ['Manila'] }],
        ['no list', {}],
        ['a trip with one end', { airports: ['MNL'], route: { origin: 'MNL' } }],
    ])('refuses %s', (_label, body) => {
        expect(LoungeSearch.safeParse(body).success).toBe(false);
    });

    it('takes the airports the trip lands at, checked as the others are', () => {
        expect(LoungeSearch.parse({ airports: ['MNL'], arrivals: ['icn', 'ICN'] })).toEqual({ airports: ['MNL'], arrivals: ['ICN'] });
        expect(LoungeSearch.parse({ airports: ['MNL'], arrivals: [] })).toEqual({ airports: ['MNL'], arrivals: [] });
        expect(LoungeSearch.safeParse({ airports: ['MNL'], arrivals: ['Seoul'] }).success).toBe(false);
        expect(LoungeSearch.safeParse({ airports: ['MNL'], arrivals: ['MNL', 'ICN', 'NRT', 'KIX', 'SIN'] }).success).toBe(false);
    });

    it("takes the trip's two ends, upper-cased, when they are given", () => {
        expect(LoungeSearch.parse({ airports: ['MNL'], route: { origin: 'mnl', destination: 'icn' } }))
            .toEqual({ airports: ['MNL'], route: { origin: 'MNL', destination: 'ICN' } });
    });
});

describe('loungePairAirportUrl', () => {
    it("is the airport's LoungePair page, untagged", () => {
        expect(loungePairAirportUrl('ICN')).toBe('https://www.loungepair.com/at/ICN/');
    });
});

describe('safeLounges', () => {
    it('keeps a good lounge as it is', () => {
        expect(safeLounges([lounge()])).toEqual([lounge()]);
    });

    it('puts the cheapest first and the unpriced last', () => {
        const out = safeLounges([
            lounge({ id: 'a', price: null }),
            lounge({ id: 'b', price: { amount: 42, currency: 'USD' } }),
            lounge({ id: 'c', price: { amount: 35, currency: 'USD' } }),
        ]);
        expect(out.map(l => l.id)).toEqual(['c', 'b', 'a']);
    });

    it.each([
        ['no id', { id: '' }],
        ['no name', { name: '  ' }],
        ['plain http', { url: 'http://www.loungepair.com/at/MNL/garden-lounge/' }],
        ['another host', { url: 'https://evil.example/at/MNL/' }],
        ['a host that only ends like it', { url: 'https://notloungepair.com/at/MNL/' }],
        ['a login in the address', { url: 'https://www.loungepair.com@evil.example/at/MNL/' }],
        ['another page of theirs', { url: 'https://www.loungepair.com/account/signup' }],
        ['not a URL', { url: 'garden-lounge' }],
    ])('drops a lounge with %s', (_label, over) => {
        expect(safeLounges([lounge(over)])).toEqual([]);
    });

    it("takes the tag off a link: ours is added when someone leaves for LoungePair", () => {
        const [out] = safeLounges([lounge({ url: 'https://www.loungepair.com/at/MNL/garden-lounge/?ref=someoneelse&x=1' })]);
        expect(out.url).toBe('https://www.loungepair.com/at/MNL/garden-lounge/?x=1');
    });

    it('drops an image that is not https', () => {
        expect(safeLounges([lounge({ image: 'http://images.example/l1.jpg' })])[0].image).toBeNull();
    });

    it.each([
        ['nothing', { amount: 0, currency: 'USD' }],
        ['not a number', { amount: Number.NaN, currency: 'USD' }],
        ['a word for a currency', { amount: 30, currency: 'dollars' }],
    ])('drops a price of %s', (_label, price) => {
        expect(safeLounges([lounge({ price })])[0].price).toBeNull();
    });

    it('upper-cases the currency', () => {
        expect(safeLounges([lounge({ price: { amount: 30, currency: 'usd' } })])[0].price).toEqual({ amount: 30, currency: 'USD' });
    });

    it('trims the words, and empties a blank terminal or location', () => {
        const [out] = safeLounges([lounge({ name: '  Garden Lounge ', terminal: ' ', location: ' Airside ' })]);
        expect(out).toMatchObject({ name: 'Garden Lounge', terminal: null, location: 'Airside' });
    });

    it('keeps whose flights a lounge serves, and takes anything else for not known', () => {
        expect(safeLounges([lounge({ serves: 'domestic' })])[0].serves).toBe('domestic');
        expect(safeLounges([lounge({ serves: 'everyone' as never })])[0].serves).toBeNull();
        expect(safeLounges([lounge({ serves: undefined as never })])[0].serves).toBeNull();
    });

    it('keeps what an offer is, and drops one we cannot name', () => {
        expect(safeLounges([lounge({ kind: 'spa' })])[0].kind).toBe('spa');
        expect(safeLounges([lounge({ kind: 'casino' as never })])).toEqual([]);
        expect(safeLounges([lounge({ kind: undefined as never })])).toEqual([]);
    });

    it('keeps who can get to it, and takes anything else for departures', () => {
        expect(safeLounges([lounge({ access: 'arrivals' })])[0].access).toBe('arrivals');
        expect(safeLounges([lounge({ access: 'both' })])[0].access).toBe('both');
        expect(safeLounges([lounge({ access: 'nobody' as never })])[0].access).toBe('departures');
        expect(safeLounges([lounge({ access: undefined as never })])[0].access).toBe('departures');
    });

    it('keeps one of a repeated lounge', () => {
        expect(safeLounges([lounge(), lounge({ name: 'Garden Lounge (again)' })]).map(l => l.name)).toEqual(['Garden Lounge']);
    });
});

describe('sortOutLounges', () => {
    it('keeps the good ones, cheapest first, and drops none', () => {
        expect(sortOutLounges([lounge({ id: 'a', price: { amount: 40, currency: 'USD' } }), lounge({ id: 'b' })]))
            .toEqual({ lounges: [lounge({ id: 'b' }), lounge({ id: 'a', price: { amount: 40, currency: 'USD' } })], dropped: [] });
    });

    it.each([
        ['no id', { id: '' }, { id: null, name: 'Garden Lounge', reason: 'no_id', detail: null }],
        ['no name', { name: ' ' }, { id: 'l1', name: null, reason: 'no_name', detail: null }],
        ['a kind we cannot name', { kind: 'casino' as never }, { id: 'l1', name: 'Garden Lounge', reason: 'unknown_kind', detail: 'casino' }],
        ['no kind', { kind: undefined as never }, { id: 'l1', name: 'Garden Lounge', reason: 'unknown_kind', detail: null }],
        ['plain http', { url: 'http://www.loungepair.com/at/MNL/' }, { id: 'l1', name: 'Garden Lounge', reason: 'bad_link', detail: 'not https' }],
        ['another host', { url: 'https://evil.example/at/MNL/' }, { id: 'l1', name: 'Garden Lounge', reason: 'bad_link', detail: 'evil.example' }],
        ['a login in the address', { url: 'https://www.loungepair.com@evil.example/at/MNL/' }, { id: 'l1', name: 'Garden Lounge', reason: 'bad_link', detail: 'a login in the address' }],
        ['another page of theirs', { url: 'https://www.loungepair.com/account/signup' }, { id: 'l1', name: 'Garden Lounge', reason: 'bad_link', detail: 'another page: /account/signup' }],
        ['not a URL', { url: 'garden-lounge' }, { id: 'l1', name: 'Garden Lounge', reason: 'bad_link', detail: 'not a URL' }],
        ['no link', { url: undefined as never }, { id: 'l1', name: 'Garden Lounge', reason: 'bad_link', detail: 'no link' }],
    ])('says why it dropped one with %s', (_label, over, why) => {
        expect(sortOutLounges([lounge(over)])).toEqual({ lounges: [], dropped: [why] });
    });

    it('says a second with the same id is a duplicate', () => {
        expect(sortOutLounges([lounge(), lounge({ name: 'Garden Lounge (again)' })]).dropped)
            .toEqual([{ id: 'l1', name: 'Garden Lounge (again)', reason: 'duplicate', detail: null }]);
    });

    it('is what safeLounges keeps', () => {
        const raw = [lounge(), lounge({ id: 'x', url: 'https://evil.example/' })];
        expect(safeLounges(raw)).toEqual(sortOutLounges(raw).lounges);
    });
});
