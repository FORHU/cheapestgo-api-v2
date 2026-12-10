import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const partnerBanner = vi.hoisted(() => vi.fn());
vi.mock('@/services/recommendations.service', () => ({ partnerBanner }));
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
beforeEach(() => { partnerBanner.mockReset(); });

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
