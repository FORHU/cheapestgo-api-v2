import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    TRAVELPAYOUTS_API_TOKEN: undefined as string | undefined,
    TRAVELPAYOUTS_MARKER: '123456',
    TRAVELPAYOUTS_TRS: '100000',
    TRAVELOKA_CAMREF: undefined as string | undefined,
    TRAVELOKA_INDONESIA_CAMREF: undefined as string | undefined,
    TRAVELOKA_MALAYSIA_CAMREF: undefined as string | undefined,
    TRAVELOKA_KOREA_CAMREF: undefined as string | undefined,
    TRAVELOKA_AUSTRALIA_CAMREF: undefined as string | undefined,
    RECOMMENDATION_DEALS: [] as unknown[],
    TRAVELOKA_BANNERS: [] as unknown[],
}));
vi.mock('@/config', () => ({ config: cfg }));
const auto = vi.hoisted(() => ({ banners: vi.fn() }));
vi.mock('@/services/partnerizeBanners.service', () => ({ partnerizeBanners: auto.banners }));

import { partnerBanner, recommenderEnabled, sizedBanners, toPick, visitorMarket } from '@/services/recommendations.service';
import type { Candidate } from '@/lib/recommendations/types';

/** Nothing configured; a test sets what it needs. */
beforeEach(() => {
    cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
    cfg.TRAVELOKA_CAMREF = undefined;
    cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
    cfg.TRAVELOKA_MALAYSIA_CAMREF = undefined;
    cfg.TRAVELOKA_KOREA_CAMREF = undefined;
    cfg.TRAVELOKA_AUSTRALIA_CAMREF = undefined;
    cfg.RECOMMENDATION_DEALS = [];
    cfg.TRAVELOKA_BANNERS = [];
    auto.banners.mockReset().mockResolvedValue([]);
});

describe('recommenderEnabled', () => {
    it('is off while no partner program or deal is configured', () => {
        expect(recommenderEnabled()).toBe(false);
    });

    it('is on with the three Travelpayouts values', () => {
        cfg.TRAVELPAYOUTS_API_TOKEN = 'tp-token';
        expect(recommenderEnabled()).toBe(true);
    });

    it("is on with any country's Traveloka campaign", () => {
        cfg.TRAVELOKA_KOREA_CAMREF = 'kr1';
        expect(recommenderEnabled()).toBe(true);
    });

    it('is on with a deal', () => {
        cfg.RECOMMENDATION_DEALS = [{ key: 'RECOMMENDATION_DEAL_SEOUL' }];
        expect(recommenderEnabled()).toBe(true);
    });
});

describe('toPick', () => {
    const partner: Candidate = {
        id: 'c4', kind: 'hotel', source: 'partner', network: 'partnerize', title: 'Traveloka', brand: 'Traveloka',
        facts: { deal: true }, price: null, target: { type: 'external', url: 'https://prf.hn/click/camref:x' },
    };

    it('gives the browser what a row shows: no id, no facts and no network', () => {
        expect(toPick(partner)).toEqual({
            kind: 'hotel', source: 'partner', title: 'Traveloka', brand: 'Traveloka', price: null,
            target: { type: 'external', url: 'https://prf.hn/click/camref:x' }, sponsored: true, deal: null,
            flight: null,
        });
    });

    it("marks a partner's offer sponsored, and never our own", () => {
        const own: Candidate = {
            id: 'c1', kind: 'hotel', source: 'cheapestgo', network: null, title: 'Cheap Hotel', brand: null, facts: {},
            price: { amount: 60, currency: 'USD', basis: 'nightly' }, target: { type: 'hotel', hotelId: 'h1' },
        };
        expect(toPick(own).sponsored).toBe(false);
    });

    it('carries a deal', () => {
        const deal = { endsOn: '2026-12-31', code: 'CG10', terms: null };
        expect(toPick({ ...partner, deal }).deal).toEqual(deal);
    });

    it("carries a flight's details", () => {
        const flight = {
            departAt: '2027-01-10T00:35:00+08:00', arriveAt: null, stops: 1, durationMinutes: 470,
            airline: { code: '5J', name: 'Cebu Pacific' }, flightNumber: '5J188',
        };
        expect(toPick({ ...partner, kind: 'flight', flight }).flight).toEqual(flight);
    });
});

describe('visitorMarket', () => {
    it("reports the visitor's country and the Traveloka campaign it got", () => {
        cfg.TRAVELOKA_MALAYSIA_CAMREF = 'my1';
        const { traveloka, market } = visitorMarket('my');
        expect(market).toEqual({ country: 'MY', traveloka: 'MY' });
        expect(traveloka?.camref).toBe('my1');
    });

    it('reports an unknown country, and no campaign while there is no global one', () => {
        expect(visitorMarket()).toEqual({ traveloka: null, market: { country: null, traveloka: null } });
    });
});

/** Banners as config.ts hands them over, parsed from TRAVELOKA_BANNER_* variables. */
const bannerOf = (market: string, camref: string, alt: string) => ({
    key: `TRAVELOKA_BANNER_${market}`, market, slots: ['landing', 'hotel_search'],
    href: `https://prf.hn/click/camref:${camref}/creativeref:1`, image: `https://prf.hn/display/camref:${camref}/creativeref:1`,
    width: 728, height: 90, alt,
});

/** A banner Partnerize lists for a campaign, as the service keeps it. */
const autoOf = (camref: string, alt: string, extra: Record<string, unknown> = {}) => ({
    camref, creativeId: `c-${alt}`, shape: 'wide',
    href: `https://prf.hn/click/camref:${camref}/creativeref:c-${alt}`,
    image: { src: `https://creative.prf.hn/source/camref:${camref}/creativeref:c-${alt}`, width: 728, height: 90, alt },
    startsAt: null, endsAt: null, addedAt: 0, ...extra,
});

describe('partnerBanner', () => {
    beforeEach(() => {
        cfg.TRAVELOKA_MALAYSIA_CAMREF = 'my1';
        cfg.TRAVELOKA_CAMREF = 'gl1';
        cfg.TRAVELOKA_BANNERS = [bannerOf('MY', 'my1', 'Malaysia'), bannerOf('global', 'gl1', 'Global')];
    });

    it("gives a visitor their own campaign's banner, and says whose it is", async () => {
        expect(await partnerBanner('landing', 'my')).toEqual({
            banner: {
                href: 'https://prf.hn/click/camref:my1/creativeref:1',
                image: { src: 'https://prf.hn/display/camref:my1/creativeref:1', width: 728, height: 90, alt: 'Malaysia' },
            },
            market: { country: 'MY', traveloka: 'MY' },
        });
    });

    it('gives a visitor elsewhere, or of unknown country, the global banner', async () => {
        expect((await partnerBanner('landing', 'PH')).banner?.image.alt).toBe('Global');
        expect((await partnerBanner('hotel_search')).banner?.image.alt).toBe('Global');
        expect((await partnerBanner('hotel_search')).market).toEqual({ country: null, traveloka: 'global' });
    });

    it('gives nothing for a slot no banner names, or while the visitor has no campaign', async () => {
        expect((await partnerBanner('flight_search', 'MY')).banner).toBeNull();
        cfg.TRAVELOKA_CAMREF = undefined;
        expect(await partnerBanner('landing', 'PH')).toEqual({ banner: null, market: { country: 'PH', traveloka: null } });
    });

    it("gives a visitor whose country's campaign is unset the global banner", async () => {
        cfg.TRAVELOKA_MALAYSIA_CAMREF = undefined;
        expect((await partnerBanner('landing', 'MY')).banner?.image.alt).toBe('Global');
    });

    it("fills a slot no TRAVELOKA_BANNER_* names with the campaign's banner from Partnerize", async () => {
        auto.banners.mockResolvedValue([autoOf('gl1', 'Auto global'), autoOf('my1', 'Auto Malaysia')]);
        expect(await partnerBanner('flight_search', 'MY')).toEqual({
            banner: {
                href: 'https://prf.hn/click/camref:my1/creativeref:c-Auto Malaysia',
                image: { src: 'https://creative.prf.hn/source/camref:my1/creativeref:c-Auto Malaysia', width: 728, height: 90, alt: 'Auto Malaysia' },
            },
            market: { country: 'MY', traveloka: 'MY' },
        });
    });

    it('lets a TRAVELOKA_BANNER_* banner win over the ones from Partnerize', async () => {
        auto.banners.mockResolvedValue([autoOf('my1', 'Auto Malaysia')]);
        expect((await partnerBanner('landing', 'MY')).banner?.image.alt).toBe('Malaysia');
        expect(auto.banners).not.toHaveBeenCalled();
    });

    it('asks Partnerize nothing for a visitor with no campaign', async () => {
        cfg.TRAVELOKA_CAMREF = undefined;
        cfg.TRAVELOKA_BANNERS = [];
        expect((await partnerBanner('landing', 'PH')).banner).toBeNull();
        expect(auto.banners).not.toHaveBeenCalled();
    });
});

describe('sizedBanners', () => {
    const rect = (camref: string, alt: string, extra: Record<string, unknown> = {}) =>
        autoOf(camref, alt, { shape: 'other', image: { ...autoOf(camref, alt).image, width: 300, height: 250 }, ...extra });

    beforeEach(() => {
        cfg.TRAVELOKA_MALAYSIA_CAMREF = 'my1';
        cfg.TRAVELOKA_KOREA_CAMREF = 'kr1';
        cfg.TRAVELOKA_CAMREF = 'gl1';
        cfg.TRAVELOKA_BANNERS = [bannerOf('MY', 'my1', 'Malaysia')];
        auto.banners.mockResolvedValue([]);
    });

    it("gives every banner of the size in the visitor's campaign, TRAVELOKA_BANNER_* first, with each creative's id", async () => {
        auto.banners.mockResolvedValue([autoOf('my1', 'Auto Malaysia'), autoOf('gl1', 'Auto global'), rect('my1', 'Rect')]);
        expect(await sizedBanners('728x90', 'MY')).toEqual({
            banners: [
                {
                    href: 'https://prf.hn/click/camref:my1/creativeref:1',
                    image: { src: 'https://prf.hn/display/camref:my1/creativeref:1', width: 728, height: 90, alt: 'Malaysia' },
                    creative: 'TRAVELOKA_BANNER_MY',
                },
                {
                    href: 'https://prf.hn/click/camref:my1/creativeref:c-Auto Malaysia',
                    image: { src: 'https://creative.prf.hn/source/camref:my1/creativeref:c-Auto Malaysia', width: 728, height: 90, alt: 'Auto Malaysia' },
                    creative: 'c-Auto Malaysia',
                },
            ],
            market: { country: 'MY', traveloka: 'MY' },
        });
        expect((await sizedBanners('300x250', 'MY')).banners.map(b => b.image.alt)).toEqual(['Rect']);
        expect((await sizedBanners('300x600', 'MY')).banners).toEqual([]);
    });

    it("gives the named market's campaign alone, wherever the visitor is: AirangGo's Korean campaign", async () => {
        auto.banners.mockResolvedValue([rect('my1', 'Malaysia rect'), rect('kr1', 'Korea rect'), rect('gl1', 'Global rect')]);
        expect(await sizedBanners('300x250', 'PH', 'KR')).toEqual({
            banners: [expect.objectContaining({ creative: 'c-Korea rect' })],
            market: { country: 'PH', traveloka: 'KR' },
        });
    });

    it("gives nothing for a named market whose camref is unset, never the global campaign's in its place", async () => {
        cfg.TRAVELOKA_KOREA_CAMREF = undefined;
        auto.banners.mockResolvedValue([rect('gl1', 'Global rect')]);
        expect(await sizedBanners('300x250', 'KR', 'KR')).toEqual({ banners: [], market: { country: 'KR', traveloka: null } });
        expect(auto.banners).not.toHaveBeenCalled();
    });

    it('gives at most five, and a banner set in both places once', async () => {
        const many = Array.from({ length: 7 }, (_, i) => rect('my1', `R${i}`, { addedAt: 10 - i }));
        auto.banners.mockResolvedValue(many);
        expect((await sizedBanners('300x250', 'MY')).banners.map(b => b.image.alt)).toEqual(['R0', 'R1', 'R2', 'R3', 'R4']);

        auto.banners.mockResolvedValue([{ ...autoOf('my1', 'Same'), href: 'https://prf.hn/click/camref:my1/creativeref:1' }]);
        expect((await sizedBanners('728x90', 'MY')).banners.map(b => b.creative)).toEqual(['TRAVELOKA_BANNER_MY']);
    });
});
