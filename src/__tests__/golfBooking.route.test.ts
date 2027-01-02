import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

/** Production hides golf on the websites; this asserts the API does not sell it either. */
const reached = vi.hoisted(() => vi.fn());
const controller = vi.hoisted(() => () => class {
    constructor() {
        return new Proxy({}, {
            get: (_t, name) => (_req: unknown, res: any) => { reached(String(name)); res.json({ ok: true }); },
        });
    }
});

vi.mock('@/middleware/rate-limit.middleware', () => ({ golfBookingRateLimit: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock('@/middleware/auth.middleware', () => {
    const pass = (req: any, _res: unknown, next: () => void) => { req.user = { sub: 'golfer' }; next(); };
    return { requireAuth: pass, optionalAuth: pass };
});
vi.mock('@/controllers/golf.controller', () => ({ GolfController: controller() }));
vi.mock('@/controllers/golfBookings.controller', () => ({ GolfBookingsController: controller() }));

import golf from '@/routes/golf.route';

let server: Server;
let base: string;

beforeAll(async () => {
    server = express().use(express.json()).use('/golf', golf).listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => { reached.mockReset(); vi.stubEnv('DEPLOY_ENV', 'production'); vi.stubEnv('GOLF_BOOKING_ENABLED', ''); });
afterEach(() => vi.unstubAllEnvs());

const post = (path: string) => fetch(base + path, { method: 'POST' });

describe('POST /golf/bookings', () => {
    it('is refused in production before a payment is opened', async () => {
        const res = await post('/golf/bookings');
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'GOLF_BOOKING_OFF' });
        expect(reached).not.toHaveBeenCalled();
    });

    it('opens in production only when the setting says so', async () => {
        vi.stubEnv('GOLF_BOOKING_ENABLED', 'true');
        expect((await post('/golf/bookings')).status).toBe(200);
        expect(reached).toHaveBeenCalledWith('start');
    });

    it('works elsewhere, unless the setting is `false`', async () => {
        vi.stubEnv('DEPLOY_ENV', 'staging');
        expect((await post('/golf/bookings')).status).toBe(200);
        vi.stubEnv('GOLF_BOOKING_ENABLED', 'false');
        expect((await post('/golf/bookings')).status).toBe(403);
    });
});

it('still lets a golfer read and cancel a booking they have', async () => {
    expect((await fetch(`${base}/golf/bookings/CG-ABC123`)).status).toBe(200);
    expect((await post('/golf/bookings/CG-ABC123/cancel')).status).toBe(200);
});
