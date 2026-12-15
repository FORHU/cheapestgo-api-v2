import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const partnerBanner = vi.hoisted(() => vi.fn());
const recommend = vi.hoisted(() => vi.fn());
const sizedBanners = vi.hoisted(() => vi.fn());
vi.mock('@/services/recommendations.service', () => ({ partnerBanner, recommend, sizedBanners }));
const compareOffers = vi.hoisted(() => vi.fn());
vi.mock('@/services/priceComparison.service', () => ({ compareOffers }));
const flightDeals = vi.hoisted(() => vi.fn());
vi.mock('@/services/flightDeals.service', () => ({ flightDeals }));
vi.mock('@/middleware/rate-limit.middleware', () => ({
    recommendationsRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import router from '@/routes/recommendations.route';
import { errorMiddleware } from '@/middleware/error.middleware';

let server: Server;
let base: string;

beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/recommendations', router);
    app.use(errorMiddleware);
    server = app.listen(0);
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
// Braces matter: a function returned from beforeEach is run as teardown, and mockReset() returns
// the mock — so the bare arrow would call partnerBanner() after each test.
beforeEach(() => { partnerBanner.mockReset(); recommend.mockReset(); sizedBanners.mockReset(); compareOffers.mockReset(); flightDeals.mockReset(); });

const post = (body: unknown, headers: Record<string, string> = {}) => fetch(`${base}/recommendations`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const VALID = { surface: 'property', trip: { destination: { city: 'Seoul' }, adults: 2, currency: 'usd', locale: 'en' } };
const NO_PICKS = { requestId: 'r1', picks: [], market: { country: null, traveloka: null } };

describe('POST /recommendations', () => {
    it('refuses an invalid body with 422 and does not run the recommender', async () => {
        const res = await post({ surface: 'nowhere', trip: {} });
        expect(res.status).toBe(422);
        expect(((await res.json()) as { error: string }).error).toBe('VALIDATION_ERROR');
        expect(recommend).not.toHaveBeenCalled();
    });

    it('passes the parsed request to the recommender and returns its answer', async () => {
        recommend.mockResolvedValue(NO_PICKS);
        const res = await post(VALID);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(NO_PICKS);
        // no CF-IPCountry header: a visitor whose country is unknown
        expect(recommend).toHaveBeenCalledWith(expect.objectContaining({
            limit: 4, trip: expect.objectContaining({ currency: 'USD' }),
        }), undefined);
    });

    it("passes on the visitor's country from Cloudflare's CF-IPCountry header", async () => {
        recommend.mockResolvedValue(NO_PICKS);
        await post(VALID, { 'CF-IPCountry': 'MY' });
        expect(recommend).toHaveBeenCalledWith(expect.objectContaining({ surface: 'property' }), 'MY');
    });

    it('answers 500 when the recommender throws', async () => {
        recommend.mockRejectedValue(new Error('boom'));
        expect((await post(VALID)).status).toBe(500);
    });
});

describe('GET /recommendations/banner', () => {
    const NO_BANNER = { banner: null, market: { country: null, traveloka: null } };
    const get = (query: string, headers: Record<string, string> = {}) =>
        fetch(`${base}/recommendations/banner${query}`, { headers });

    it("returns the slot's banner for the visitor's country, kept private to their browser", async () => {
        const answer = {
            banner: { href: 'https://prf.hn/click/camref:my1', image: { src: 'https://prf.hn/display/x', width: 728, height: 90, alt: 'Deals' } },
            market: { country: 'MY', traveloka: 'MY' },
        };
        partnerBanner.mockResolvedValue(answer);
        const res = await get('?slot=landing', { 'CF-IPCountry': 'MY' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(answer);
        expect(partnerBanner).toHaveBeenCalledWith('landing', 'MY');
        // it differs by country, so no shared cache may keep one visitor's answer for another
        expect(res.headers.get('cache-control')).toMatch(/^private/);
    });

    it('asks for an unknown country when the header is missing', async () => {
        partnerBanner.mockResolvedValue(NO_BANNER);
        await get('?slot=hotel_search');
        expect(partnerBanner).toHaveBeenCalledWith('hotel_search', undefined);
    });

    it('passes a failure on, as the other routes do', async () => {
        partnerBanner.mockRejectedValue(new Error('boom'));
        const res = await get('?slot=landing');
        expect(res.status).toBe(500);
    });

    it('refuses a slot that is not one of the banner slots with 422', async () => {
        for (const query of ['?slot=checkout', '']) {
            const res = await get(query);
            expect(res.status).toBe(422);
        }
        expect(partnerBanner).not.toHaveBeenCalled();
    });

    describe('by size, as the ad slots ask', () => {
        const NONE = { banners: [], market: { country: null, traveloka: null } };

        it("returns the size's banners for the visitor's country, kept private to their browser", async () => {
            const answer = {
                banners: [{ href: 'https://prf.hn/click/camref:my1', image: { src: 'https://prf.hn/display/x', width: 300, height: 250, alt: 'Deals' }, creative: '9' }],
                market: { country: 'MY', traveloka: 'MY' },
            };
            sizedBanners.mockResolvedValue(answer);
            const res = await get('?size=300x250', { 'CF-IPCountry': 'MY' });
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual(answer);
            expect(sizedBanners).toHaveBeenCalledWith('300x250', 'MY', undefined);
            expect(partnerBanner).not.toHaveBeenCalled();
            expect(res.headers.get('cache-control')).toMatch(/^private/);
        });

        it('passes on the market a storefront names, in any case', async () => {
            sizedBanners.mockResolvedValue(NONE);
            await get('?size=320x100&market=kr');
            expect(sizedBanners).toHaveBeenCalledWith('320x100', undefined, 'KR');
            await get('?size=320x100&market=Global');
            expect(sizedBanners).toHaveBeenLastCalledWith('320x100', undefined, 'global');
        });

        it('refuses a size that is not an ad size, or a market that is not a campaign, with 422', async () => {
            for (const query of ['?size=160x600', '?size=', '?size=300x250&market=PH']) {
                const res = await get(query);
                expect(res.status).toBe(422);
            }
            expect(sizedBanners).not.toHaveBeenCalled();
        });
    });
});

const postCompare = (body: unknown, headers: Record<string, string> = {}) => fetch(`${base}/recommendations/compare`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const COMPARE = {
    surface: 'flight_search',
    trip: { destination: { city: 'Seoul', iata: 'SEL' }, adults: 1, currency: 'usd', locale: 'en' },
};

describe('POST /recommendations/compare', () => {
    it('refuses a page that is not a search page with 422, and compares nothing', async () => {
        const res = await postCompare({ ...COMPARE, surface: 'property' });
        expect(res.status).toBe(422);
        expect(((await res.json()) as { error: string }).error).toBe('VALIDATION_ERROR');
        expect(compareOffers).not.toHaveBeenCalled();
    });

    it("passes the parsed request and the visitor's country on, and returns the comparison", async () => {
        const answer = { requestId: 'r1', kind: 'flight', offers: [], compare: [], market: { country: 'MY', traveloka: null } };
        compareOffers.mockResolvedValue(answer);
        const res = await postCompare(COMPARE, { 'CF-IPCountry': 'MY' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(answer);
        expect(compareOffers).toHaveBeenCalledWith(expect.objectContaining({
            surface: 'flight_search', trip: expect.objectContaining({ currency: 'USD' }),
        }), 'MY');
    });

    it('passes an unknown country on when the header is missing', async () => {
        compareOffers.mockResolvedValue({ requestId: 'r1', kind: 'flight', offers: [], compare: [], market: { country: null, traveloka: null } });
        await postCompare(COMPARE);
        expect(compareOffers).toHaveBeenCalledWith(expect.anything(), undefined);
    });

    it('answers 500 when the comparison throws', async () => {
        compareOffers.mockRejectedValue(new Error('boom'));
        expect((await postCompare(COMPARE)).status).toBe(500);
    });
});

describe('GET /recommendations/flight-deals', () => {
    const NO_DEALS = { origin: null, deals: [] };
    const get = (query: string, headers: Record<string, string> = {}) =>
        fetch(`${base}/recommendations/flight-deals${query}`, { headers });

    it("passes the parsed query and the visitor's country on, kept private to their browser", async () => {
        const answer = { origin: { iata: 'MNL', name: 'Manila' }, deals: [] };
        flightDeals.mockResolvedValue(answer);
        const res = await get('?origin=mnl&currency=php&locale=ko', { 'CF-IPCountry': 'PH' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(answer);
        expect(flightDeals).toHaveBeenCalledWith({ origin: 'MNL', currency: 'PHP', locale: 'ko' }, 'PH');
        // without an origin it differs by country, so no shared cache may keep one visitor's answer for another
        expect(res.headers.get('cache-control')).toMatch(/^private/);
    });

    it("asks in English, from the visitor's own city, when the page names neither", async () => {
        flightDeals.mockResolvedValue(NO_DEALS);
        await get('?currency=usd');
        expect(flightDeals).toHaveBeenCalledWith({ currency: 'USD', locale: 'en' }, undefined);
    });

    it.each([
        ['no currency', '?origin=MNL'],
        ['an origin that is not an airport code', '?origin=Manila&currency=usd'],
        ['a language the site does not have', '?currency=usd&locale=fr'],
    ])('refuses %s with 422', async (_label, query) => {
        expect((await get(query)).status).toBe(422);
        expect(flightDeals).not.toHaveBeenCalled();
    });

    it('answers 500 when the deals throw', async () => {
        flightDeals.mockRejectedValue(new Error('boom'));
        expect((await get('?currency=usd')).status).toBe(500);
    });
});
