import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const referralFlights = vi.hoisted(() => vi.fn());
vi.mock('@/services/referralFlights.service', () => ({ referralFlights }));
vi.mock('@/middleware/rate-limit.middleware', () => ({
    referralsRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const referralLink = vi.hoisted(() => vi.fn());
vi.mock('@/config', () => ({ config: {} }));
vi.mock('@/lib/redis', () => ({ redis: {} }));
vi.mock('@/lib/referrals/links', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/referrals/links')>()),
    referralLink,
}));
const airportLounges = vi.hoisted(() => vi.fn());
vi.mock('@/services/lounges.service', () => ({ airportLounges }));

import router from '@/routes/referrals.route';
import { errorMiddleware } from '@/middleware/error.middleware';

let server: Server;
let base: string;

beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/referrals', router);
    app.use(errorMiddleware);
    server = app.listen(0);
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => { referralFlights.mockReset(); referralLink.mockReset(); airportLounges.mockReset(); });

const post = (body: unknown) => fetch(`${base}/referrals/flights`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

// The body the flight search page sends to POST /flights/search, and its currency.
const PAGE_SEARCH = {
    origin: 'mnl', destination: 'ICN', departureDate: '2027-01-12', returnDate: null,
    adults: 2, children: 0, infants: 0, cabinClass: 'economy', tripType: 'one-way', currency: 'krw',
};

describe('POST /referrals/flights', () => {
    it("takes the page's own search, and answers the service's offers", async () => {
        referralFlights.mockResolvedValue({ offers: [], partner: 'aviasales', mode: 'data' });
        const res = await post(PAGE_SEARCH);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({ offers: [], partner: 'aviasales', mode: 'data' });
        expect(referralFlights).toHaveBeenCalledWith({
            origin: 'MNL', destination: 'ICN', departureDate: '2027-01-12', returnDate: null,
            adults: 2, children: 0, infants: 0, cabinClass: 'economy', currency: 'KRW',
        });
    });

    it.each([
        ['a city name', { origin: 'Manila' }],
        ['a date in another format', { departureDate: '12/01/2027' }],
        ['no adults', { adults: 0 }],
        ['the same airport twice', { destination: 'MNL' }],
        ['a return before the departure', { returnDate: '2027-01-10' }],
        ['an unknown cabin', { cabinClass: 'deluxe' }],
    ])('refuses %s with 422 and asks no partner', async (_label, change) => {
        const res = await post({ ...PAGE_SEARCH, ...change });
        expect(res.status).toBe(422);
        expect(referralFlights).not.toHaveBeenCalled();
    });
});

describe('POST /referrals/link', () => {
    const postLink = (body: unknown) => fetch(`${base}/referrals/link`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const FARE = 'https://www.aviasales.com/search/MNL1201ICN1?t=abc&marker=123456';

    it("answers Travelpayouts' link for an offer's Aviasales link, never to be cached", async () => {
        referralLink.mockResolvedValue({ url: 'https://aviasales.tpo.li/kYdrdOoe', tracked: true });
        const res = await postLink({ partner: 'aviasales', url: FARE });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({ url: 'https://aviasales.tpo.li/kYdrdOoe', tracked: true });
        expect(referralLink).toHaveBeenCalledWith(FARE, { partner: 'aviasales' });
    });

    it('passes a Klook link on with where it was clicked', async () => {
        const KLOOK = 'https://www.klook.com/destination/c13-seoul/4-transport/';
        referralLink.mockResolvedValue({ url: 'https://klook.tpo.li/AbCdEf12', tracked: true });

        const res = await postLink({ partner: 'klook', url: KLOOK, placement: 'map_menu' });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ url: 'https://klook.tpo.li/AbCdEf12', tracked: true });
        expect(referralLink).toHaveBeenCalledWith(KLOOK, { partner: 'klook', placement: 'map_menu' });
    });

    it('refuses a placement it does not know with a 422', async () => {
        const res = await postLink({ partner: 'klook', url: 'https://www.klook.com/hotels/', placement: 'footer' });
        expect(res.status).toBe(422);
        expect(referralLink).not.toHaveBeenCalled();
    });

    it('refuses any other link with a 422, and asks nothing', async () => {
        const res = await postLink({ url: 'https://evil.example/search/MNL1201ICN1' });
        expect(res.status).toBe(422);
        expect(referralLink).not.toHaveBeenCalled();
    });
});

describe('POST /referrals/lounges', () => {
    const postLounges = (body: unknown) => fetch(`${base}/referrals/lounges`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    it("takes the trip's airports, and answers the service's lounges, never to be cached", async () => {
        airportLounges.mockResolvedValue({ airports: [], partner: 'loungepair', mode: 'mock' });
        const res = await postLounges({ airports: ['mnl', 'ICN', 'MNL'] });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({ airports: [], partner: 'loungepair', mode: 'mock' });
        expect(airportLounges).toHaveBeenCalledWith({ airports: ['MNL', 'ICN'] });
    });

    it("passes on the trip's two ends", async () => {
        airportLounges.mockResolvedValue({ airports: [], partner: 'loungepair', mode: 'live' });
        const res = await postLounges({ airports: ['MNL'], route: { origin: 'mnl', destination: 'icn' } });
        expect(res.status).toBe(200);
        expect(airportLounges).toHaveBeenCalledWith({ airports: ['MNL'], route: { origin: 'MNL', destination: 'ICN' } });
    });

    it('passes on the airports the trip lands at', async () => {
        airportLounges.mockResolvedValue({ airports: [], arrivals: [], partner: 'loungepair', mode: 'live' });
        const res = await postLounges({ airports: ['MNL'], arrivals: ['icn', 'ICN'] });
        expect(res.status).toBe(200);
        expect(airportLounges).toHaveBeenCalledWith({ airports: ['MNL'], arrivals: ['ICN'] });
    });

    it.each([
        ['no airports', { airports: [] }],
        ['five airports', { airports: ['MNL', 'ICN', 'NRT', 'KIX', 'SIN'] }],
        ['a city name', { airports: ['Manila'] }],
        ['no body to speak of', {}],
        ['a trip with one end', { airports: ['MNL'], route: { origin: 'MNL' } }],
        ['a city name where it lands', { airports: ['MNL'], arrivals: ['Seoul'] }],
        ['five airports where it lands', { airports: ['MNL'], arrivals: ['MNL', 'ICN', 'NRT', 'KIX', 'SIN'] }],
    ])('refuses %s with 422 and asks no provider', async (_label, body) => {
        const res = await postLounges(body);
        expect(res.status).toBe(422);
        expect(airportLounges).not.toHaveBeenCalled();
    });
});
