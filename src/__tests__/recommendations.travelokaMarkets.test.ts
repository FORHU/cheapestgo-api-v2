import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    TRAVELOKA_CAMREF: undefined as string | undefined,
    TRAVELOKA_INDONESIA_CAMREF: undefined as string | undefined,
    TRAVELOKA_MALAYSIA_CAMREF: undefined as string | undefined,
    TRAVELOKA_KOREA_CAMREF: undefined as string | undefined,
    TRAVELOKA_AUSTRALIA_CAMREF: undefined as string | undefined,
}));
vi.mock('@/config', () => ({ config: cfg }));

import { anyTravelokaCampaign, opensOn, travelokaCampaign, travelokaCampaignOf, travelokaCampaigns } from '@/lib/recommendations/travelokaMarkets';

const GLOBAL = { market: 'global', camref: 'global1', site: 'https://www.traveloka.com/en-en' };

/** Every campaign approved; a test that needs one missing unsets it. */
beforeEach(() => {
    cfg.TRAVELOKA_CAMREF = 'global1';
    cfg.TRAVELOKA_INDONESIA_CAMREF = 'id1';
    cfg.TRAVELOKA_MALAYSIA_CAMREF = 'my1';
    cfg.TRAVELOKA_KOREA_CAMREF = 'kr1';
    cfg.TRAVELOKA_AUSTRALIA_CAMREF = 'au1';
});

describe('travelokaCampaign', () => {
    it.each([
        ['ID', 'id1', 'https://www.traveloka.com/en-id'],
        ['MY', 'my1', 'https://www.traveloka.com/en-my'],
        ['KR', 'kr1', 'https://www.traveloka.com/ko-kr'],
        ['AU', 'au1', 'https://www.traveloka.com/en-au'],
    ])("sends a visitor in %s to that country's campaign and storefront", (country, camref, site) => {
        expect(travelokaCampaign(country)).toEqual({ market: country, camref, site });
    });

    it('reads the country however it is written', () => {
        expect(travelokaCampaign(' my ')?.market).toBe('MY');
    });

    // XX is Cloudflare's unknown country and T1 its Tor exit; undefined is a request without the header
    it.each(['PH', 'US', 'XX', 'T1', '', undefined])(
        'sends a visitor from %j to the global campaign, on the international site',
        (country) => {
            expect(travelokaCampaign(country)).toEqual(GLOBAL);
        },
    );

    it("sends a visitor to the global campaign while their country's camref is unset", () => {
        cfg.TRAVELOKA_KOREA_CAMREF = undefined;
        expect(travelokaCampaign('KR')).toEqual(GLOBAL);
    });

    it('has no campaign for a visitor no country campaign covers while TRAVELOKA_CAMREF is unset', () => {
        cfg.TRAVELOKA_CAMREF = undefined;
        expect(travelokaCampaign('PH')).toBeNull();
        expect(travelokaCampaign('ID')?.market).toBe('ID');
    });
});

describe('anyTravelokaCampaign', () => {
    const unsetAll = () => {
        cfg.TRAVELOKA_CAMREF = undefined;
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        cfg.TRAVELOKA_MALAYSIA_CAMREF = undefined;
        cfg.TRAVELOKA_KOREA_CAMREF = undefined;
        cfg.TRAVELOKA_AUSTRALIA_CAMREF = undefined;
    };

    it('is false while no camref is set', () => {
        unsetAll();
        expect(anyTravelokaCampaign()).toBe(false);
    });

    it('is true with the global camref alone, or one country camref alone', () => {
        unsetAll();
        cfg.TRAVELOKA_CAMREF = 'global1';
        expect(anyTravelokaCampaign()).toBe(true);
        unsetAll();
        cfg.TRAVELOKA_AUSTRALIA_CAMREF = 'au1';
        expect(anyTravelokaCampaign()).toBe(true);
    });
});

describe('opensOn', () => {
    const korea = { site: 'https://www.traveloka.com/ko-kr' };

    it("accepts a page on the campaign's own storefront, in any of its languages", () => {
        expect(opensOn('https://www.traveloka.com/ko-kr/activities/korea/product/lotte-world-1', korea)).toBe(true);
        expect(opensOn('https://www.traveloka.com/en-kr/hotel', korea)).toBe(true);
    });

    it('accepts a page that names no storefront', () => {
        expect(opensOn('https://www.traveloka.com/promo/year-end', korea)).toBe(true);
    });

    it("refuses another storefront's page", () => {
        expect(opensOn('https://www.traveloka.com/en-id/activities/indonesia/product/nusa-penida-1', korea)).toBe(false);
        expect(opensOn('https://www.traveloka.com/en-id/hotel', GLOBAL)).toBe(false);
        expect(opensOn('https://www.traveloka.com/en-en/hotel', GLOBAL)).toBe(true);
    });
});

describe('travelokaCampaigns', () => {
    it('lists every campaign with a camref, the global one last', () => {
        cfg.TRAVELOKA_KOREA_CAMREF = undefined;
        expect(travelokaCampaigns().map(c => [c.market, c.camref])).toEqual([
            ['ID', 'id1'], ['MY', 'my1'], ['AU', 'au1'], ['global', 'global1'],
        ]);
    });

    it('lists none while no camref is set', () => {
        for (const key of Object.keys(cfg) as Array<keyof typeof cfg>) cfg[key] = undefined;
        expect(travelokaCampaigns()).toEqual([]);
    });
});

describe('travelokaCampaignOf', () => {
    it("gives the market's own campaign", () => {
        expect(travelokaCampaignOf('KR')).toEqual({ market: 'KR', camref: 'kr1', site: 'https://www.traveloka.com/ko-kr' });
        expect(travelokaCampaignOf('global')).toEqual(GLOBAL);
    });

    it('gives nothing while its camref is unset, never the global campaign in its place', () => {
        cfg.TRAVELOKA_KOREA_CAMREF = undefined;
        expect(travelokaCampaignOf('KR')).toBeNull();
        cfg.TRAVELOKA_CAMREF = undefined;
        expect(travelokaCampaignOf('global')).toBeNull();
    });
});
