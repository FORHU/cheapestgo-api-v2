import { describe, it, expect, vi, beforeEach } from 'vitest';

const COMFORTPASS = 'https://comfortpass.travel/?ref=cheapestgo';

const cfg = vi.hoisted(() => ({
    XAI_API_KEY: 'xai-key' as string | undefined,
    XAI_MODEL: 'grok-test',
    TRAVELPAYOUTS_API_TOKEN: 'tp-token',
    TRAVELPAYOUTS_MARKER: '123456',
    TRAVELPAYOUTS_TRS: '100000',
    COMFORTPASS_REFERRAL_URL: 'https://comfortpass.travel/?ref=cheapestgo',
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

import { recommend } from '@/services/recommendations.service';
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
// Candidate ids, in the order the service numbers them:
//   c1 Dear Hotel, c2 Cheap Hotel (own) · c3 Aviasales fare ·
//   c4 Booking.com, c5 Trip.com hotels, c6 Trip.com flights, c7 GetYourGuide (Travelpayouts) ·
//   c8 ComfortPass (direct)

beforeEach(() => {
    vi.clearAllMocks();
    cfg.XAI_API_KEY = 'xai-key';
    m.cacheGet.mockResolvedValue(null);
    m.cacheSet.mockResolvedValue(undefined);
    m.aviasales.mockResolvedValue([AVIASALES_FARE]);
    m.links.mockImplementation(async (urls: string[]) => new Map(urls.map(u => [u, `aff:${u}`] as const)));
});

describe('recommend', () => {
    it('is off, and calls no one, when a key is missing', async () => {
        cfg.XAI_API_KEY = undefined;
        const res = await recommend(request());
        expect(res).toMatchObject({ ranker: 'disabled', picks: [] });
        expect(m.aviasales).not.toHaveBeenCalled();
        expect(m.grok).not.toHaveBeenCalled();
    });

    it("returns Grok's picks in its order, Travelpayouts links converted and marked sponsored", async () => {
        m.grok.mockResolvedValue([
            { id: 'c4', reason: 'More choice near Myeongdong.' },
            { id: 'c2', reason: 'Cheapest stay on the list.' },
            { id: 'c7', reason: 'Day tours from the centre.' },
        ]);
        const res = await recommend(request());
        expect(res.ranker).toBe('grok');
        expect(res.picks.map(p => p.title)).toEqual(['Booking.com', 'Cheap Hotel', 'GetYourGuide']);
        expect(res.picks[0]).toMatchObject({ source: 'partner', sponsored: true, price: null, reason: 'More choice near Myeongdong.' });
        expect(res.picks[0].target).toEqual({ type: 'external', url: expect.stringMatching(/^aff:https:\/\/www\.booking\.com\//) });
        expect(res.picks[1]).toMatchObject({ source: 'cheapestgo', sponsored: false, target: { type: 'hotel', hotelId: 'h-cheap' } });
        expect(res.picks[0]).not.toHaveProperty('network');
        expect(m.links).toHaveBeenCalledWith(expect.any(Array), 'grok_hotel_search');
    });

    it("passes a direct partner's referral link through without converting it", async () => {
        m.grok.mockResolvedValue([{ id: 'c8', reason: 'Skip the queues at Manila.' }, { id: 'c2', reason: 'Cheapest stay.' }]);
        const res = await recommend(request());
        expect(res.picks[0]).toMatchObject({
            brand: 'ComfortPass', kind: 'airport_service', source: 'partner', sponsored: true,
            target: { type: 'external', url: COMFORTPASS },
        });
        expect(m.links).not.toHaveBeenCalled();
    });

    it('caches a Grok answer for ten minutes', async () => {
        m.grok.mockResolvedValue([{ id: 'c2', reason: 'Cheapest.' }]);
        const res = await recommend(request());
        expect(m.cacheSet).toHaveBeenCalledWith(expect.stringMatching(/^grok:rec:v1:/), res, 600);
    });

    it('answers from the cache with a fresh requestId', async () => {
        m.cacheGet.mockResolvedValue({ requestId: 'old', ranker: 'grok', picks: [] });
        const res = await recommend(request());
        expect(res.requestId).not.toBe('old');
        expect(m.grok).not.toHaveBeenCalled();
    });

    it('drops a Travelpayouts pick whose link did not convert', async () => {
        m.grok.mockResolvedValue([{ id: 'c4', reason: 'a' }, { id: 'c2', reason: 'b' }, { id: 'c7', reason: 'c' }]);
        m.links.mockImplementation(async (urls: string[]) =>
            new Map(urls.filter(u => u.includes('booking.com')).map(u => [u, `aff:${u}`] as const)));
        const res = await recommend(request());
        expect(res.picks.map(p => p.title)).toEqual(['Booking.com', 'Cheap Hotel']);
    });

    it('falls back, uncached and without reasons, when Grok fails', async () => {
        m.grok.mockRejectedValue(new Error('xAI answered 503'));
        const res = await recommend(request());
        expect(res.ranker).toBe('fallback');
        // cheapest own hotel, the Aviasales fare, then one unpriced partner per kind not yet shown
        expect(res.picks.map(p => p.title)).toEqual(['Cheap Hotel', '5J MNL → SEL', 'GetYourGuide', 'ComfortPass']);
        expect(res.picks.every(p => p.reason === null)).toBe(true);
        expect(m.cacheSet).not.toHaveBeenCalled();
    });

    it('keeps one CheapestGo pick when Grok chose only partners', async () => {
        m.grok.mockResolvedValue([{ id: 'c4', reason: 'a' }, { id: 'c3', reason: 'b' }, { id: 'c7', reason: 'c' }]);
        const res = await recommend(request({ limit: 3 }));
        expect(res.picks.map(p => p.title)).toEqual(['Booking.com', '5J MNL → SEL', 'Dear Hotel']);
        expect(res.picks[2].reason).toBeNull();
    });

    it('does not call Grok when there is nothing to rank', async () => {
        m.aviasales.mockResolvedValue([]);
        const res = await recommend(request({ want: ['esim'], ownResults: undefined }));
        expect(res).toMatchObject({ ranker: 'grok', picks: [] });
        expect(m.grok).not.toHaveBeenCalled();
    });
});
