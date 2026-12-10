import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const partnerBanner = vi.hoisted(() => vi.fn());
vi.mock('@/services/recommendations.service', () => ({ partnerBanner }));
const compareOffers = vi.hoisted(() => vi.fn());
vi.mock('@/services/priceComparison.service', () => ({ compareOffers }));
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
beforeEach(() => { partnerBanner.mockReset(); compareOffers.mockReset(); });

describe('GET /recommendations/banner', () => {
    const NO_BANNER = { banner: null, market: { country: null, traveloka: null } };
    const get = (query: string, headers: Record<string, string> = {}) =>
        fetch(`${base}/recommendations/banner${query}`, { headers });

    it("returns the slot's banner for the visitor's country, kept private to their browser", async () => {
        const answer = {
            banner: { href: 'https://prf.hn/click/camref:my1', image: { src: 'https://prf.hn/display/x', width: 728, height: 90, alt: 'Deals' } },
            market: { country: 'MY', traveloka: 'MY' },
        };
        partnerBanner.mockReturnValue(answer);
        const res = await get('?slot=landing', { 'CF-IPCountry': 'MY' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(answer);
        expect(partnerBanner).toHaveBeenCalledWith('landing', 'MY');
        // it differs by country, so no shared cache may keep one visitor's answer for another
        expect(res.headers.get('cache-control')).toMatch(/^private/);
    });

    it('asks for an unknown country when the header is missing', async () => {
        partnerBanner.mockReturnValue(NO_BANNER);
        await get('?slot=hotel_search');
        expect(partnerBanner).toHaveBeenCalledWith('hotel_search', undefined);
    });

    it('refuses a slot that is not one of the banner slots with 422', async () => {
        for (const query of ['?slot=checkout', '']) {
            const res = await get(query);
            expect(res.status).toBe(422);
        }
        expect(partnerBanner).not.toHaveBeenCalled();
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

    it('no longer serves the strip', async () => {
        const res = await fetch(`${base}/recommendations`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(COMPARE),
        });
        expect(res.status).toBe(404);
    });
});
