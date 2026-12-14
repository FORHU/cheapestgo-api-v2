import { describe, it, expect } from 'vitest';
import { bannerFor, bannersOfSize, parseBanners, type Banner } from '@/lib/recommendations/banners';

const json = (value: unknown) => JSON.stringify(value);

const MY_CAMREF = '1100lMy';
const GLOBAL_CAMREF = '1100lGlobal';
const MY = { market: 'MY' as const, camref: MY_CAMREF };
const GLOBAL = { market: 'global' as const, camref: GLOBAL_CAMREF };

const HOTELS_728 = {
    market: 'MY',
    slots: ['landing', 'hotel_search'],
    href: `https://prf.hn/click/camref:${MY_CAMREF}/creativeref:1101l111`,
    image: `https://prf.hn/display/camref:${MY_CAMREF}/creativeref:1101l111`,
    width: 728,
    height: 90,
    alt: 'Traveloka hotel deals',
};

const banner = (extra: Partial<Banner> = {}): Banner => ({
    ...HOTELS_728, market: 'MY', slots: ['landing', 'hotel_search'], key: 'TRAVELOKA_BANNER_MY', ...extra,
});

describe('parseBanners', () => {
    it('reads one banner per TRAVELOKA_BANNER_<NAME> variable, ordered by name, numbers by value', () => {
        const { banners, problems } = parseBanners({
            TRAVELOKA_BANNER_MY_10: json({ ...HOTELS_728, alt: 'Tenth' }),
            TRAVELOKA_BANNER_MY_2:  json({ ...HOTELS_728, alt: 'Second' }),
            TRAVELOKA_BANNER_:      json(HOTELS_728),   // no name: not one of ours
            OTHER_VARIABLE:         json(HOTELS_728),
        });
        expect(problems).toEqual([]);
        expect(banners.map(b => [b.key, b.alt])).toEqual([
            ['TRAVELOKA_BANNER_MY_2', 'Second'],
            ['TRAVELOKA_BANNER_MY_10', 'Tenth'],
        ]);
    });

    it('takes the market in any case', () => {
        const { banners } = parseBanners({
            TRAVELOKA_BANNER_A: json({ ...HOTELS_728, market: 'my' }),
            TRAVELOKA_BANNER_B: json({ ...HOTELS_728, market: 'Global' }),
        });
        expect(banners.map(b => b.market)).toEqual(['MY', 'global']);
    });

    it('unwraps a value kept in quotes, as docker --env-file keeps them, and ignores an empty one', () => {
        const { banners, problems } = parseBanners({
            TRAVELOKA_BANNER_MY: `'${json(HOTELS_728)}'`,
            TRAVELOKA_BANNER_EMPTY: '  ',
        });
        expect(problems).toEqual([]);
        expect(banners).toHaveLength(1);
    });

    it('leaves out a banner that does not parse, naming its variable, and keeps the rest', () => {
        const { banners, problems } = parseBanners({
            TRAVELOKA_BANNER_A_NOT_JSON:  '{market: MY}',
            TRAVELOKA_BANNER_B_HTTP:      json({ ...HOTELS_728, href: 'http://prf.hn/click/camref:1100lMy' }),
            TRAVELOKA_BANNER_C_ELSEWHERE: json({ ...HOTELS_728, href: 'https://www.traveloka.com/en-my' }),
            TRAVELOKA_BANNER_D_IMAGE:     json({ ...HOTELS_728, image: 'http://prf.hn/display/x' }),
            TRAVELOKA_BANNER_E_SLOT:      json({ ...HOTELS_728, slots: ['checkout'] }),
            TRAVELOKA_BANNER_F_MARKET:    json({ ...HOTELS_728, market: 'PH' }),
            TRAVELOKA_BANNER_G_SIZE:      json({ ...HOTELS_728, width: undefined }),
            TRAVELOKA_BANNER_H_TYPO:      json({ ...HOTELS_728, alt_text: 'x' }),
            TRAVELOKA_BANNER_Z_GOOD:      json(HOTELS_728),
        });
        expect(banners.map(b => b.key)).toEqual(['TRAVELOKA_BANNER_Z_GOOD']);
        expect(problems).toHaveLength(8);
        expect(problems[0]).toMatch(/^TRAVELOKA_BANNER_A_NOT_JSON left out: its value is not valid JSON/);
        expect(problems[1]).toMatch(/^TRAVELOKA_BANNER_B_HTTP left out: href: /);
        expect(problems[2]).toMatch(/^TRAVELOKA_BANNER_C_ELSEWHERE left out: href: /);
        expect(problems[3]).toMatch(/^TRAVELOKA_BANNER_D_IMAGE left out: image: /);
        expect(problems[4]).toMatch(/^TRAVELOKA_BANNER_E_SLOT left out: slots\.0: /);
        expect(problems[5]).toMatch(/^TRAVELOKA_BANNER_F_MARKET left out: market: /);
        expect(problems[6]).toMatch(/^TRAVELOKA_BANNER_G_SIZE left out: width: /);
        expect(problems[7]).toMatch(/^TRAVELOKA_BANNER_H_TYPO left out: /);
    });
});

describe('bannerFor', () => {
    it("gives the first banner of the visitor's campaign that names the slot, as the page shows it", () => {
        const banners = [
            banner({ key: 'A', slots: ['flight_search'], alt: 'Flights' }),
            banner({ key: 'B', alt: 'Hotels' }),
            banner({ key: 'C', alt: 'Hotels again' }),
        ];
        expect(bannerFor('hotel_search', MY, banners)).toEqual({
            href: HOTELS_728.href,
            image: { src: HOTELS_728.image, width: 728, height: 90, alt: 'Hotels' },
        });
    });

    it('gives nothing while the visitor has no campaign, or no banner names the slot', () => {
        expect(bannerFor('landing', null, [banner()])).toBeNull();
        expect(bannerFor('flight_search', MY, [banner()])).toBeNull();
        expect(bannerFor('landing', MY, [])).toBeNull();
    });

    it("never shows another campaign's banner: a global visitor gets the global one", () => {
        const globalBanner = banner({
            key: 'G', market: 'global', alt: 'Global',
            href: `https://prf.hn/click/camref:${GLOBAL_CAMREF}/creativeref:1101l222`,
        });
        expect(bannerFor('landing', GLOBAL, [banner(), globalBanner])?.image.alt).toBe('Global');
        expect(bannerFor('landing', MY, [globalBanner])).toBeNull();
    });

    it("skips a banner whose link carries another campaign's camref, as when the wrong code was pasted", () => {
        const pastedWrong = banner({ key: 'A', alt: 'Wrong', href: 'https://prf.hn/click/camref:1100lSomeoneElse/creativeref:9' });
        expect(bannerFor('landing', MY, [pastedWrong, banner({ key: 'B', alt: 'Right' })])?.image.alt).toBe('Right');
    });

    it('accepts a link that names no camref, such as a Partnerize short link', () => {
        expect(bannerFor('landing', MY, [banner({ href: 'https://prf.hn/l/AbC123' })])?.href).toBe('https://prf.hn/l/AbC123');
    });
});

describe('parseBanners, for the ad slots', () => {
    it('reads a banner that names no slots: one only the ad slots, which ask by size, show', () => {
        const { slots: _slots, ...sizeOnly } = HOTELS_728;
        const { banners, problems } = parseBanners({ TRAVELOKA_BANNER_RECT: json({ ...sizeOnly, width: 300, height: 250 }) });
        expect(problems).toEqual([]);
        expect(banners[0]).toMatchObject({ slots: [], width: 300, height: 250 });
        expect(bannerFor('landing', MY, banners)).toBeNull();
    });
});

describe('bannersOfSize', () => {
    it("gives every one of the campaign's banners of exactly that size, whatever slots it names, with its variable as the creative", () => {
        const banners = [
            banner({ key: 'TRAVELOKA_BANNER_A', slots: ['flight_search'], alt: 'Flights' }),
            banner({ key: 'TRAVELOKA_BANNER_B', width: 300, height: 250, alt: 'Rect' }),
            banner({ key: 'TRAVELOKA_BANNER_C', slots: [], alt: 'No slots' }),
        ];
        expect(bannersOfSize('728x90', MY, banners)).toEqual([
            { href: HOTELS_728.href, image: { src: HOTELS_728.image, width: 728, height: 90, alt: 'Flights' }, creative: 'TRAVELOKA_BANNER_A' },
            { href: HOTELS_728.href, image: { src: HOTELS_728.image, width: 728, height: 90, alt: 'No slots' }, creative: 'TRAVELOKA_BANNER_C' },
        ]);
        expect(bannersOfSize('300x250', MY, banners).map(b => b.image.alt)).toEqual(['Rect']);
        expect(bannersOfSize('320x50', MY, banners)).toEqual([]);
    });

    it("gives nothing without a campaign, and never another campaign's", () => {
        const pastedWrong = banner({ href: 'https://prf.hn/click/camref:1100lSomeoneElse/creativeref:9' });
        expect(bannersOfSize('728x90', null, [banner()])).toEqual([]);
        expect(bannersOfSize('728x90', GLOBAL, [banner()])).toEqual([]);
        expect(bannersOfSize('728x90', MY, [pastedWrong])).toEqual([]);
    });
});
