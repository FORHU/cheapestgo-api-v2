import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const recommend = vi.hoisted(() => vi.fn());
vi.mock('@/services/recommendations.service', () => ({ recommend }));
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
// the mock — so the bare arrow would call recommend() after each test.
beforeEach(() => { recommend.mockReset(); });

const post = (body: unknown) => fetch(`${base}/recommendations`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const VALID = { surface: 'property', trip: { destination: { city: 'Seoul' }, adults: 2, currency: 'usd', locale: 'en' } };

describe('POST /recommendations', () => {
    it('refuses an invalid body with 422 and does not run the recommender', async () => {
        const res = await post({ surface: 'nowhere', trip: {} });
        expect(res.status).toBe(422);
        expect(((await res.json()) as { error: string }).error).toBe('VALIDATION_ERROR');
        expect(recommend).not.toHaveBeenCalled();
    });

    it('passes the parsed request to the recommender and returns its answer', async () => {
        recommend.mockResolvedValue({ requestId: 'r1', ranker: 'grok', picks: [] });
        const res = await post(VALID);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ requestId: 'r1', ranker: 'grok', picks: [] });
        expect(recommend).toHaveBeenCalledWith(expect.objectContaining({
            limit: 4, trip: expect.objectContaining({ currency: 'USD' }),
        }));
    });

    it('answers 500 when the recommender throws', async () => {
        recommend.mockRejectedValue(new Error('boom'));
        expect((await post(VALID)).status).toBe(500);
    });
});
