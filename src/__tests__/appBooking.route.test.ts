import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

/**
 * The app and the websites share one API, and the websites are to sell while the app does not.
 * So the refusal is asserted on the real routes: before the payment is opened, on the headers
 * released apps send, and never on a browser's call.
 */
const opened = vi.hoisted(() => vi.fn());
const answer = vi.hoisted(() => (name: string) => (_req: unknown, res: any) => { opened(name); res.json({ ok: true }); });
const controller = vi.hoisted(() => (names: string[]) => class {
    constructor() { for (const n of names) (this as any)[n] = answer(n); }
});

vi.mock('@/config', () => ({ config: {} }));
vi.mock('@/lib/prisma', () => ({ prisma: { admin_settings: { findUnique: async () => ({ value: 'the-key' }) } } }));
vi.mock('@/lib/hotels/travelgatex', () => ({ tgxGraphQL: vi.fn(), getTgxConfig: vi.fn() }));
vi.mock('@/lib/observability/suppliers', () => ({ supplierFetch: vi.fn(), supplierJson: vi.fn() }));
vi.mock('@/middleware/rate-limit.middleware', () => ({ searchRateLimit: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock('@/middleware/auth.middleware', () => {
    const pass = (req: any, _res: unknown, next: () => void) => { req.user = { sub: 'traveller' }; next(); };
    return { requireAuth: pass, optionalAuth: pass };
});
vi.mock('@/services/flights.service', () => ({ FlightsService: class { book = async () => { opened('mobile book'); return {}; }; } }));
vi.mock('@/controllers/flights.controller', () => ({ FlightsController: controller([
    'search', 'offer', 'bags', 'seatMap', 'fareRules', 'offerRefresh', 'revalidate', 'priceCalendar', 'priceCalendarLive',
    'tripDetails', 'ticketDisplay', 'bookingNote', 'book', 'confirm', 'bookingStatus', 'cancelQuote', 'cancelBooking', 'refreshStatus',
]) }));
vi.mock('@/controllers/hotels.controller', () => ({ HotelsController: class {
    constructor() { return new Proxy({}, { get: (_t, name) => answer(String(name)) }); }
} }));

import flights from '@/routes/flights.route';
import hotels from '@/routes/hotels.route';
import mobile from '@/routes/mobile.route';
import { appBookingEnabled } from '@/middleware/appBooking.middleware';

let server: Server;
let base: string;

beforeAll(async () => {
    const app = express().use(express.json()).use('/flights', flights).use('/hotels', hotels).use('/mobile', mobile);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => { opened.mockReset(); vi.stubEnv('DEPLOY_ENV', 'production'); });
afterEach(() => vi.unstubAllEnvs());

/** What every released version sends (lib/shared/lib/http.dart). */
const APP = { 'X-Requested-By': 'cheapestgo-client' };
const WEB = { Origin: 'https://cheapestgo.com' };
const post = (path: string, headers: Record<string, string>) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}',
});

describe.each([
    ['/flights/book', 'book'],
    ['/hotels/create-payment', 'createPayment'],
])('POST %s in production', (path, handler) => {
    it('refuses the app before a payment is opened', async () => {
        const res = await post(path, APP);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'APP_BOOKING_OFF' });
        expect(opened).not.toHaveBeenCalled();
    });

    it('lets the website through', async () => {
        expect((await post(path, WEB)).status).toBe(200);
        expect(opened).toHaveBeenCalledWith(handler);
    });
});

it('refuses the key-only mobile route too', async () => {
    const res = await post('/mobile/flights/book', { 'X-Mobile-Api-Key': 'the-key' });
    expect(res.status).toBe(403);
    expect(opened).not.toHaveBeenCalled();
});

it.each(['/flights/search', '/flights/confirm', '/hotels/search', '/hotels/confirm'])(
    'leaves %s alone for the app', async (path) => {
        expect((await post(path, APP)).status).toBe(200);
    });

describe('the settings', () => {
    it('are separate: opening flights in the app leaves hotels refused', async () => {
        vi.stubEnv('APP_FLIGHT_BOOKING_ENABLED', 'true');
        expect((await post('/flights/book', APP)).status).toBe(200);
        expect((await post('/hotels/create-payment', APP)).status).toBe(403);
    });

    it('are off in production and on elsewhere when unset, and `false` is off anywhere', () => {
        expect(appBookingEnabled('flight')).toBe(false);
        vi.stubEnv('DEPLOY_ENV', 'staging');
        expect(appBookingEnabled('flight')).toBe(true);
        vi.stubEnv('APP_FLIGHT_BOOKING_ENABLED', 'false');
        expect(appBookingEnabled('flight')).toBe(false);
        expect(appBookingEnabled('hotel')).toBe(true);
    });
});
