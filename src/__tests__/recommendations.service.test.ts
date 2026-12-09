import { describe, it, expect, vi, beforeEach } from 'vitest';

const COMFORTPASS = 'https://comfortpass.travel/?ref=cheapestgo';

const CAMREF = '1100lTest';

const cfg = vi.hoisted(() => ({
    XAI_API_KEY: 'xai-key' as string | undefined,
    XAI_MODEL: 'grok-test',
    TRAVELPAYOUTS_API_TOKEN: 'tp-token' as string | undefined,
    TRAVELPAYOUTS_MARKER: '123456',
    TRAVELPAYOUTS_TRS: '100000',
    COMFORTPASS_REFERRAL_URL: 'https://comfortpass.travel/?ref=cheapestgo' as string | undefined,
    TRAVELOKA_CAMREF: undefined as string | undefined,
    TRAVELOKA_INDONESIA_CAMREF: '1100lTest' as string | undefined,
    TRAVELOKA_MALAYSIA_CAMREF: undefined as string | undefined,
    TRAVELOKA_KOREA_CAMREF: undefined as string | undefined,
    TRAVELOKA_AUSTRALIA_CAMREF: undefined as string | undefined,
    TRAVELOKA_HOTEL_GEOS: new Map<string, string>(),
    RECOMMENDATION_DEALS: [] as unknown[],
    TRAVELOKA_BANNERS: [] as unknown[],
}));
const m = vi.hoisted(() => ({
    aviasales: vi.fn(), grok: vi.fn(), links: vi.fn(), cacheGet: vi.fn(), cacheSet: vi.fn(),
}));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/recommendations/cache', () => ({ cacheGetJson: m.cacheGet, cacheSetJson: m.cacheSet, sha256: (s: string) => s }));
vi.mock('@/lib/recommendations/candidates/aviasales', () => ({ aviasalesCandidates: m.aviasales }));
vi.mock('@/lib/recommendations/grok', () => ({ rankWithGrok: m.grok }));
vi.mock('@/lib/recommendations/affiliate', () => ({ toAffiliateLinks: m.links }));

import { partnerBanner, recommend } from '@/services/recommendations.service';
import { RecommendationsRequest, type CandidateDraft } from '@/lib/recommendations/types';

const AVIASALES_FARE: CandidateDraft = {
    kind: 'flight', source: 'partner', network: 'travelpayouts', title: '5J MNL → SEL', brand: 'Aviasales',
    facts: { stops: 0 }, price: { amount: 182, currency: 'USD', basis: 'from' },
    target: { type: 'external', url: 'https://www.aviasales.com/search/MNL1001SEL17011' },
};

const request = (extra: Record<string, unknown> = {}) => RecommendationsRequest.parse({
    surface: 'hotel_search',
    trip: {
        destination: { city: 'Seoul', iata: 'SEL' }, origin: { iata: 'MNL' },
        checkIn: '2027-01-10', checkOut: '2027-01-17', departDate: '2027-01-10',
        adults: 2, currency: 'USD', locale: 'en',
    },
    ownResults: { hotels: [
        { id: 'h-dear', name: 'Dear Hotel', nightlyRate: 140 },
        { id: 'h-cheap', name: 'Cheap Hotel', nightlyRate: 60 },
    ] },
    ...extra,
});
// Candidate ids, in the order the service numbers them (no deals unless a test sets them; any
// come after the Aviasales fare and push the catalogue's numbers up):
//   c1 Dear Hotel, c2 Cheap Hotel (own) · c3 Aviasales fare ·
//   c4 hotels, c5 flights (Traveloka, Partnerize) ·
//   c6 Booking.com, c7 Trip.com flights, c8 GetYourGuide (Travelpayouts) ·
//   c9 ComfortPass (direct) ·
//   c10 activities, c11 eSIM, c12 airport transfer (Traveloka, Partnerize)

/** A deal as config.ts hands it over, parsed from a RECOMMENDATION_DEAL_* variable. */
const SEOUL_DEAL = {
    key: 'RECOMMENDATION_DEAL_SEOUL', brand: 'Traveloka', kind: 'activity', title: 'Lotte World, 15% off',
    url: 'https://www.traveloka.com/en-id/activities/korea/product/lotte-world-1', cities: ['Seoul', 'SEL'],
    ends: '2099-12-31', code: 'CHEAPGO15', terms: 'New users only',
};
const KLOOK_LINK = 'https://affiliate.klook.com/redirect?aid=1&k_site=https%3A%2F%2Fwww.klook.com%2Factivity%2F1%2F';

/** A pick as brand:kind for partners, by title for CheapestGo's own. */
const label = (p: { source: string; brand: string | null; kind: string; title: string }) =>
    (p.source === 'partner' ? `${p.brand}:${p.kind}` : p.title);

beforeEach(() => {
    vi.clearAllMocks();
    cfg.XAI_API_KEY = 'xai-key';
    cfg.TRAVELPAYOUTS_API_TOKEN = 'tp-token';
    cfg.COMFORTPASS_REFERRAL_URL = COMFORTPASS;
    cfg.TRAVELOKA_CAMREF = undefined;
    cfg.TRAVELOKA_INDONESIA_CAMREF = CAMREF;
    cfg.TRAVELOKA_MALAYSIA_CAMREF = undefined;
    cfg.TRAVELOKA_KOREA_CAMREF = undefined;
    cfg.TRAVELOKA_AUSTRALIA_CAMREF = undefined;
    cfg.TRAVELOKA_HOTEL_GEOS = new Map();
    cfg.RECOMMENDATION_DEALS = [];
    cfg.TRAVELOKA_BANNERS = [];
    m.cacheGet.mockResolvedValue(null);
    m.cacheSet.mockResolvedValue(undefined);
    m.aviasales.mockResolvedValue([AVIASALES_FARE]);
    m.links.mockImplementation(async (urls: string[]) => new Map(urls.map(u => [u, `aff:${u}`] as const)));
});

describe('recommend', () => {
    it('is off, and calls no one, while no partner program is configured', async () => {
        cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
        cfg.COMFORTPASS_REFERRAL_URL = undefined;
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        const res = await recommend(request(), 'ID');
        expect(res).toMatchObject({ ranker: 'disabled', picks: [] });
        expect(m.aviasales).not.toHaveBeenCalled();
        expect(m.grok).not.toHaveBeenCalled();
    });

    it('ranks with the fallback, without calling Grok, while xAI is not configured', async () => {
        cfg.XAI_API_KEY = undefined;
        const res = await recommend(request(), 'ID');
        expect(res.ranker).toBe('fallback');
        // the fare holds the partner flight place, so Traveloka's flight search waits
        expect(res.picks.map(label)).toEqual(['Cheap Hotel', 'Aviasales:flight', 'Traveloka:hotel', 'GetYourGuide:activity']);
        expect(m.grok).not.toHaveBeenCalled();
    });

    it('runs on the Traveloka campaign alone, its links tracked through Partnerize as built', async () => {
        cfg.XAI_API_KEY = undefined;
        cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
        cfg.COMFORTPASS_REFERRAL_URL = undefined;
        m.aviasales.mockResolvedValue([]);   // what aviasalesCandidates answers without Travelpayouts
        const res = await recommend(request(), 'ID');
        expect(res.ranker).toBe('fallback');
        expect(res.picks.map(label)).toEqual(['Cheap Hotel', 'Traveloka:hotel', 'Traveloka:flight', 'Traveloka:activity']);
        for (const pick of res.picks.slice(1)) {
            expect(pick).toMatchObject({ source: 'partner', sponsored: true });
            expect(pick.target).toEqual({
                type: 'external',
                url: expect.stringMatching(new RegExp(`^https://prf\\.hn/click/camref:${CAMREF}/pubref:grok_hotel_search/destination:https%3A%2F%2Fwww\\.traveloka\\.com%2Fen-id%2F`)),
            });
        }
        expect(m.links).not.toHaveBeenCalled();
    });

    it('shows a deal for the trip ahead of the general link of its kind, with what its card needs', async () => {
        cfg.XAI_API_KEY = undefined;
        cfg.RECOMMENDATION_DEALS = [SEOUL_DEAL];
        const res = await recommend(request(), 'ID');
        // the deal takes the activity place GetYourGuide's general link held without it
        expect(res.picks.map(p => p.title)).toEqual(['Cheap Hotel', '5J MNL → SEL', 'Lotte World, 15% off', 'Traveloka']);
        const deal = res.picks[2];
        expect(deal).toMatchObject({
            brand: 'Traveloka', kind: 'activity', source: 'partner', sponsored: true,
            deal: { endsOn: '2099-12-31', code: 'CHEAPGO15', terms: 'New users only' },
        });
        expect(deal.target).toEqual({
            type: 'external',
            url: `https://prf.hn/click/camref:${CAMREF}/pubref:grok_hotel_search/destination:${encodeURIComponent(SEOUL_DEAL.url)}`,
        });
        expect(res.picks.filter(p => p !== deal).map(p => p.deal)).toEqual([null, null, null]);
    });

    it('is on with only a deal set, its tracking link used as issued', async () => {
        cfg.XAI_API_KEY = undefined;
        cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
        cfg.COMFORTPASS_REFERRAL_URL = undefined;
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        cfg.RECOMMENDATION_DEALS = [{ ...SEOUL_DEAL, brand: 'Klook', url: KLOOK_LINK }];
        m.aviasales.mockResolvedValue([]);
        const res = await recommend(request(), 'ID');
        expect(res.ranker).toBe('fallback');
        expect(res.picks.map(label)).toEqual(['Cheap Hotel', 'Klook:activity']);
        expect(res.picks[1].target).toEqual({ type: 'external', url: KLOOK_LINK });
        expect(m.links).not.toHaveBeenCalled();
    });

    it("returns Grok's picks in its order, Travelpayouts links converted and marked sponsored", async () => {
        m.grok.mockResolvedValue([
            { id: 'c6', reason: 'More choice near Myeongdong.' },
            { id: 'c2', reason: 'Cheapest stay on the list.' },
            { id: 'c8', reason: 'Day tours from the centre.' },
        ]);
        const res = await recommend(request(), 'ID');
        expect(res.ranker).toBe('grok');
        expect(res.picks.map(p => p.title)).toEqual(['Booking.com', 'Cheap Hotel', 'GetYourGuide']);
        expect(res.picks[0]).toMatchObject({ source: 'partner', sponsored: true, price: null, reason: 'More choice near Myeongdong.' });
        expect(res.picks[0].target).toEqual({ type: 'external', url: expect.stringMatching(/^aff:https:\/\/www\.booking\.com\//) });
        expect(res.picks[1]).toMatchObject({ source: 'cheapestgo', sponsored: false, target: { type: 'hotel', hotelId: 'h-cheap' } });
        expect(res.picks[0]).not.toHaveProperty('network');
        expect(m.links).toHaveBeenCalledWith(expect.any(Array), 'grok_hotel_search');
    });

    it("passes a direct partner's referral link through without converting it", async () => {
        m.grok.mockResolvedValue([{ id: 'c9', reason: 'Skip the queues at Manila.' }, { id: 'c2', reason: 'Cheapest stay.' }]);
        const res = await recommend(request(), 'ID');
        expect(res.picks[0]).toMatchObject({
            brand: 'ComfortPass', kind: 'airport_service', source: 'partner', sponsored: true,
            target: { type: 'external', url: COMFORTPASS },
        });
        expect(m.links).not.toHaveBeenCalled();
    });

    it('caches a Grok answer for ten minutes', async () => {
        m.grok.mockResolvedValue([{ id: 'c2', reason: 'Cheapest.' }]);
        const res = await recommend(request(), 'ID');
        // v3 keys by the visitor's Traveloka market, so no answer cached without one is served
        expect(m.cacheSet).toHaveBeenCalledWith(expect.stringMatching(/^grok:rec:v3:ID:/), res, 600);
    });

    it('answers from the cache with a fresh requestId', async () => {
        m.cacheGet.mockResolvedValue({ requestId: 'old', ranker: 'grok', picks: [], market: { country: 'XX', traveloka: 'ID' } });
        const res = await recommend(request(), 'ID');
        expect(res.requestId).not.toBe('old');
        // the cached answer was for another visitor on the same campaign; this one sees their own country
        expect(res.market).toEqual({ country: 'ID', traveloka: 'ID' });
        expect(m.grok).not.toHaveBeenCalled();
    });

    it('drops a Travelpayouts pick whose link did not convert', async () => {
        m.grok.mockResolvedValue([{ id: 'c6', reason: 'a' }, { id: 'c2', reason: 'b' }, { id: 'c8', reason: 'c' }]);
        m.links.mockImplementation(async (urls: string[]) =>
            new Map(urls.filter(u => u.includes('booking.com')).map(u => [u, `aff:${u}`] as const)));
        const res = await recommend(request(), 'ID');
        expect(res.picks.map(p => p.title)).toEqual(['Booking.com', 'Cheap Hotel']);
    });

    it('falls back, uncached and without reasons, when Grok fails', async () => {
        m.grok.mockRejectedValue(new Error('xAI answered 503'));
        const res = await recommend(request(), 'ID');
        expect(res.ranker).toBe('fallback');
        // cheapest own hotel, the Aviasales fare, then the first unpriced partner offer of each kind
        expect(res.picks.map(p => p.title)).toEqual(['Cheap Hotel', '5J MNL → SEL', 'Traveloka', 'GetYourGuide']);
        expect(res.picks.every(p => p.reason === null)).toBe(true);
        expect(m.cacheSet).not.toHaveBeenCalled();
    });

    it('keeps one CheapestGo pick when Grok chose only partners', async () => {
        m.grok.mockResolvedValue([{ id: 'c6', reason: 'a' }, { id: 'c3', reason: 'b' }, { id: 'c8', reason: 'c' }]);
        const res = await recommend(request({ limit: 3 }), 'ID');
        expect(res.picks.map(p => p.title)).toEqual(['Booking.com', '5J MNL → SEL', 'Dear Hotel']);
        expect(res.picks[2].reason).toBeNull();
    });

    it('does not call Grok when there is nothing to rank', async () => {
        m.aviasales.mockResolvedValue([]);
        const res = await recommend(request({ want: ['insurance'], ownResults: undefined }), 'ID');
        expect(res).toMatchObject({ ranker: 'grok', picks: [] });
        expect(m.grok).not.toHaveBeenCalled();
    });
});

describe("recommend: the visitor's Traveloka campaign", () => {
    /** Traveloka alone, ranked by the fallback, so every partner pick is a Traveloka link. */
    const travelokaOnly = () => {
        cfg.XAI_API_KEY = undefined;
        cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
        cfg.COMFORTPASS_REFERRAL_URL = undefined;
        m.aviasales.mockResolvedValue([]);
    };
    const partnerUrls = (res: Awaited<ReturnType<typeof recommend>>) => res.picks
        .filter(p => p.source === 'partner')
        .map(p => (p.target.type === 'external' ? decodeURIComponent(p.target.url) : ''));

    it("sends a visitor in Malaysia to the Malaysian campaign, on Traveloka's Malaysian storefront", async () => {
        travelokaOnly();
        cfg.TRAVELOKA_MALAYSIA_CAMREF = 'my1';
        const res = await recommend(request(), 'MY');
        expect(res.market).toEqual({ country: 'MY', traveloka: 'MY' });
        expect(partnerUrls(res)).toHaveLength(3);
        for (const url of partnerUrls(res)) {
            expect(url).toMatch(/^https:\/\/prf\.hn\/click\/camref:my1\/pubref:grok_hotel_search\/destination:https:\/\/www\.traveloka\.com\/en-my\//);
        }
    });

    it('sends a visitor no country campaign covers to the global campaign, on the international site', async () => {
        travelokaOnly();
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        cfg.TRAVELOKA_CAMREF = 'gl1';   // and the recommender is on with this alone
        const res = await recommend(request(), 'PH');
        expect(res.market).toEqual({ country: 'PH', traveloka: 'global' });
        expect(partnerUrls(res).length).toBeGreaterThan(0);
        for (const url of partnerUrls(res)) expect(url).toMatch(/camref:gl1\/.*destination:https:\/\/www\.traveloka\.com\/en-en\//);
    });

    it('gives a visitor no Traveloka picks when neither their country nor the global campaign is set', async () => {
        const res = await recommend(request(), 'PH');
        expect(res.market).toEqual({ country: 'PH', traveloka: null });
        expect(res.picks.map(p => p.brand)).not.toContain('Traveloka');
    });

    it('treats a request without the country header as a visitor no country campaign covers', async () => {
        travelokaOnly();
        cfg.TRAVELOKA_CAMREF = 'gl1';
        const res = await recommend(request());
        expect(res.market).toEqual({ country: null, traveloka: 'global' });
    });

    it("keys the cached answer by the visitor's campaign, so one country's links never reach another's visitors", async () => {
        cfg.TRAVELOKA_MALAYSIA_CAMREF = 'my1';
        m.grok.mockResolvedValue([{ id: 'c2', reason: 'Cheapest.' }]);
        await recommend(request(), 'MY');
        await recommend(request(), 'PH');
        const keys = m.cacheGet.mock.calls.map(([key]) => String(key));
        expect(keys[0]).toMatch(/^grok:rec:v3:MY:/);
        expect(keys[1]).toMatch(/^grok:rec:v3:none:/);
        expect(keys[0].replace(':MY:', ':')).toBe(keys[1].replace(':none:', ':'));
    });
});

/** Banners as config.ts hands them over, parsed from TRAVELOKA_BANNER_* variables. */
const bannerOf = (market: string, camref: string, alt: string) => ({
    key: `TRAVELOKA_BANNER_${market}`, market, slots: ['landing', 'hotel_search'],
    href: `https://prf.hn/click/camref:${camref}/creativeref:1`, image: `https://prf.hn/display/camref:${camref}/creativeref:1`,
    width: 728, height: 90, alt,
});

describe('partnerBanner', () => {
    beforeEach(() => {
        cfg.TRAVELOKA_MALAYSIA_CAMREF = 'my1';
        cfg.TRAVELOKA_CAMREF = 'gl1';
        cfg.TRAVELOKA_BANNERS = [bannerOf('MY', 'my1', 'Malaysia'), bannerOf('global', 'gl1', 'Global')];
    });

    it("gives a visitor their own campaign's banner, and says whose it is", () => {
        expect(partnerBanner('landing', 'my')).toEqual({
            banner: {
                href: 'https://prf.hn/click/camref:my1/creativeref:1',
                image: { src: 'https://prf.hn/display/camref:my1/creativeref:1', width: 728, height: 90, alt: 'Malaysia' },
            },
            market: { country: 'MY', traveloka: 'MY' },
        });
    });

    it('gives a visitor elsewhere, or of unknown country, the global banner', () => {
        expect(partnerBanner('landing', 'PH').banner?.image.alt).toBe('Global');
        expect(partnerBanner('hotel_search').banner?.image.alt).toBe('Global');
        expect(partnerBanner('hotel_search').market).toEqual({ country: null, traveloka: 'global' });
    });

    it('gives nothing for a slot no banner names, or while the visitor has no campaign', () => {
        expect(partnerBanner('flight_search', 'MY').banner).toBeNull();
        cfg.TRAVELOKA_CAMREF = undefined;
        expect(partnerBanner('landing', 'PH')).toEqual({ banner: null, market: { country: 'PH', traveloka: null } });
    });

    it('works while the recommender itself is off', () => {
        cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
        cfg.COMFORTPASS_REFERRAL_URL = undefined;
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        cfg.TRAVELOKA_MALAYSIA_CAMREF = undefined;
        expect(partnerBanner('landing', 'MY').banner?.image.alt).toBe('Global');
    });
});
