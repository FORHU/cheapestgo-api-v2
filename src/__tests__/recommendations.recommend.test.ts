import { describe, it, expect, vi, beforeEach } from 'vitest';

const COMFORTPASS = 'https://comfortpass.travel/?ref=cheapestgo';
const CAMREF = '1100lTest';

const cfg = vi.hoisted(() => ({
    TRAVELPAYOUTS_API_TOKEN: 'tp-token' as string | undefined,
    TRAVELPAYOUTS_MARKER: '123456',
    TRAVELPAYOUTS_TRS: '100000',
    TRAVELPAYOUTS_PROGRAMS: undefined as string | undefined,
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
const m = vi.hoisted(() => ({ aviasales: vi.fn(), links: vi.fn() }));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/recommendations/cache', () => ({ cacheGetJson: vi.fn(), cacheSetJson: vi.fn(), sha256: (s: string) => s }));
vi.mock('@/lib/recommendations/candidates/aviasales', () => ({ aviasalesCandidates: m.aviasales }));
vi.mock('@/lib/recommendations/affiliate', () => ({ toAffiliateLinks: m.links }));

import { recommend } from '@/services/recommendations.service';
import { RecommendationsRequest, type CandidateDraft } from '@/lib/recommendations/types';

const AVIASALES_FARE: CandidateDraft = {
    kind: 'flight', source: 'partner', network: 'travelpayouts', title: '5J MNL → SEL', brand: 'Aviasales',
    facts: { stops: 0 }, price: { amount: 182, currency: 'USD', basis: 'from' },
    target: { type: 'external', url: 'https://www.aviasales.com/search/MNL1001SEL17011' },
};
/** What the Links API mock turns a partner URL into. */
const converted = (url: string) => `https://tp.media/r?u=${encodeURIComponent(url)}`;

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
// Candidates in the order gathered (deals, when a test sets one, come after the Aviasales fare):
//   Dear Hotel, Cheap Hotel (own) · Aviasales fare ·
//   hotels, flights (Traveloka, Partnerize) · Booking.com, Aviasales search, Trip.com flights, Klook,
//   GetYourGuide (Travelpayouts) · ComfortPass (direct) · activities, eSIM, airport transfer
//   (Traveloka, Partnerize)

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

/** Traveloka alone, so every partner pick is a Traveloka link. */
const travelokaOnly = () => {
    cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
    cfg.COMFORTPASS_REFERRAL_URL = undefined;
    m.aviasales.mockResolvedValue([]);   // what aviasalesCandidates answers without Travelpayouts
};

beforeEach(() => {
    vi.clearAllMocks();
    cfg.TRAVELPAYOUTS_API_TOKEN = 'tp-token';
    cfg.COMFORTPASS_REFERRAL_URL = COMFORTPASS;
    cfg.TRAVELOKA_CAMREF = undefined;
    cfg.TRAVELOKA_INDONESIA_CAMREF = CAMREF;
    cfg.TRAVELOKA_MALAYSIA_CAMREF = undefined;
    cfg.RECOMMENDATION_DEALS = [];
    m.aviasales.mockResolvedValue([AVIASALES_FARE]);
    m.links.mockImplementation(async (urls: string[]) => new Map(urls.map(u => [u, converted(u)])));
});

describe('recommend', () => {
    it('is off, and calls no one, while no partner program is configured', async () => {
        cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
        cfg.COMFORTPASS_REFERRAL_URL = undefined;
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        const res = await recommend(request(), 'ID');
        expect(res).toMatchObject({ picks: [], market: { country: 'ID', traveloka: null } });
        expect(m.aviasales).not.toHaveBeenCalled();
    });

    it('leads with our cheapest stay, then the cheapest fare, then one partner offer of each kind', async () => {
        const res = await recommend(request(), 'ID');
        // the fare holds the partner flight place, so Traveloka's flight search waits
        expect(res.picks.map(label)).toEqual(['Cheap Hotel', 'Aviasales:flight', 'Traveloka:hotel', 'Klook:activity']);
        expect(res.picks[0]).toMatchObject({ source: 'cheapestgo', sponsored: false, target: { type: 'hotel', hotelId: 'h-cheap' } });
    });

    it('stops at the limit', async () => {
        const res = await recommend(request({ limit: 2 }), 'ID');
        expect(res.picks.map(label)).toEqual(['Cheap Hotel', 'Aviasales:flight']);
    });

    it('converts Travelpayouts links with the page as sub ID, and marks partners sponsored', async () => {
        const res = await recommend(request(), 'ID');
        const klook = res.picks[3];
        expect(klook).toMatchObject({ source: 'partner', sponsored: true, price: null });
        expect(klook.target).toEqual({ type: 'external', url: expect.stringMatching(/^https:\/\/tp\.media\/r\?u=https%3A%2F%2Fwww\.klook\.com/) });
        expect(klook).not.toHaveProperty('network');
        expect(m.links).toHaveBeenCalledWith(expect.any(Array), 'grok_hotel_search');
    });

    it('leaves out a partner whose link will not convert, and the next offer of its kind takes its place', async () => {
        m.links.mockImplementation(async (urls: string[]) =>
            new Map(urls.filter(u => !u.includes('klook')).map(u => [u, converted(u)])));
        const res = await recommend(request({ limit: 6 }), 'ID');
        // Klook would have held the activity place; GetYourGuide, next in the catalogue, takes it
        expect(res.picks.map(label)).toEqual([
            'Cheap Hotel', 'Aviasales:flight', 'Traveloka:hotel', 'GetYourGuide:activity', 'ComfortPass:airport_service', 'Traveloka:esim',
        ]);
    });

    it("passes a direct partner's referral link through without converting it", async () => {
        const res = await recommend(request({ limit: 6 }), 'ID');
        expect(res.picks.map(label)).toContain('ComfortPass:airport_service');
        expect(res.picks.find(p => p.brand === 'ComfortPass')).toMatchObject({
            kind: 'airport_service', source: 'partner', sponsored: true, target: { type: 'external', url: COMFORTPASS },
        });
        expect(m.links.mock.calls[0][0]).not.toContain(COMFORTPASS);
    });

    it('runs on the Traveloka campaign alone, its links tracked through Partnerize as built', async () => {
        travelokaOnly();
        const res = await recommend(request(), 'ID');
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
        travelokaOnly();
        cfg.TRAVELOKA_INDONESIA_CAMREF = undefined;
        cfg.RECOMMENDATION_DEALS = [{ ...SEOUL_DEAL, brand: 'Klook', url: KLOOK_LINK }];
        const res = await recommend(request(), 'ID');
        expect(res.picks.map(label)).toEqual(['Cheap Hotel', 'Klook:activity']);
        expect(res.picks[1].target).toEqual({ type: 'external', url: KLOOK_LINK });
        expect(m.links).not.toHaveBeenCalled();
    });

    it('answers no picks when nothing the page wants is on offer', async () => {
        m.aviasales.mockResolvedValue([]);
        const res = await recommend(request({ want: ['insurance'], ownResults: undefined }), 'ID');
        expect(res.picks).toEqual([]);
        expect(m.links).not.toHaveBeenCalled();
    });
});

describe("recommend: the visitor's Traveloka campaign", () => {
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
});
