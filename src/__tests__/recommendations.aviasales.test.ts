import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    TRAVELPAYOUTS_API_TOKEN: 'tp-token',
    TRAVELPAYOUTS_MARKER: '123456',
    TRAVELPAYOUTS_TRS: '100000' as string | undefined,
    TRAVELPAYOUTS_PROGRAMS: undefined as string | undefined,
}));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import fares from './fixtures/aviasales-prices-for-dates-mnl-sel.json';
import { aviasalesCandidates } from '@/lib/recommendations/candidates/aviasales';
import { RecommendationsRequest } from '@/lib/recommendations/types';

const request = (trip: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => RecommendationsRequest.parse({
    surface: 'flight_search',
    trip: {
        destination: { city: 'Seoul', iata: 'SEL' }, origin: { city: 'Manila', iata: 'MNL' },
        departDate: '2027-01-10', returnDate: '2027-01-17',
        adults: 1, currency: 'USD', locale: 'en', ...trip,
    },
    ...extra,
});

function answer(body: unknown, status = 200) {
    const fetchMock = vi.fn(async () => ({ ok: status === 200, status, json: async () => body }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

beforeEach(() => { cfg.TRAVELPAYOUTS_TRS = '100000'; cfg.TRAVELPAYOUTS_PROGRAMS = undefined; });
afterEach(() => vi.unstubAllGlobals());

describe('aviasalesCandidates', () => {
    it('turns cached fares into Travelpayouts flight candidates with a "from" price', async () => {
        answer(fares);
        const out = await aviasalesCandidates(request());
        expect(out).toHaveLength(3);
        expect(out[0]).toEqual({
            kind: 'flight', source: 'partner', network: 'travelpayouts', title: '5J188 MNL → SEL', brand: 'Aviasales',
            facts: { stops: 0, durationMinutes: 510, departAt: '2027-01-10T00:35:00+08:00', returnAt: '2027-01-17T07:00:00+09:00' },
            // The outbound flight's length, not the round trip's
            flight: { departAt: '2027-01-10T00:35:00+08:00', stops: 0, durationMinutes: 255 },
            price: { amount: 182, currency: 'USD', basis: 'from' },
            target: { type: 'external', url: 'https://www.aviasales.com/search/MNL1001SEL17011?t=5J17999' },
        });
    });

    it('asks Aviasales when TRAVELPAYOUTS_PROGRAMS names it', async () => {
        cfg.TRAVELPAYOUTS_PROGRAMS = 'Trip.com, Aviasales';
        answer(fares);
        expect(await aviasalesCandidates(request())).toHaveLength(3);
    });

    it("asks for the trip's route, dates and currency, with the token in a header", async () => {
        const fetchMock = answer(fares);
        await aviasalesCandidates(request());
        const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
        const params = new URL(String(url)).searchParams;
        expect(params.get('origin')).toBe('MNL');
        expect(params.get('destination')).toBe('SEL');
        expect(params.get('departure_at')).toBe('2027-01-10');
        expect(params.get('return_at')).toBe('2027-01-17');
        expect(params.get('one_way')).toBe('false');
        expect(params.get('currency')).toBe('usd');
        expect(params.get('limit')).toBe('4');
        expect((init.headers as Record<string, string>)['X-Access-Token']).toBe('tp-token');
        expect(String(url)).not.toContain('tp-token');
    });

    it.each([
        ['no origin airport', () => request({ origin: { city: 'Manila' } })],
        ['no departure date', () => request({ departDate: undefined, returnDate: undefined })],
        ['flights not wanted', () => request({}, { want: ['hotel'] })],
        // Its fares would link through Travelpayouts, which cannot convert them without all three values.
        ['Travelpayouts not fully configured', () => { cfg.TRAVELPAYOUTS_TRS = undefined; return request(); }],
        // The account lists the programs it has joined, and Aviasales is not among them.
        ['Aviasales left out of TRAVELPAYOUTS_PROGRAMS', () => { cfg.TRAVELPAYOUTS_PROGRAMS = 'Trip.com'; return request(); }],
    ])('does not call Aviasales with %s', async (_label, build) => {
        const fetchMock = answer(fares);
        expect(await aviasalesCandidates(build())).toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('names a fare by its airline alone, and takes the whole length, when Aviasales gives no more', async () => {
        const { flight_number: _n, duration_to: _d, ...bare } = fares.data[0];
        answer({ ...fares, data: [bare] });
        const [c] = await aviasalesCandidates(request());
        expect(c.title).toBe('5J MNL → SEL');
        expect(c.flight).toEqual({ departAt: '2027-01-10T00:35:00+08:00', stops: 0, durationMinutes: 510 });
    });

    it('drops the price of fares quoted in another currency', async () => {
        answer({ ...fares, currency: 'php' });
        const out = await aviasalesCandidates(request());
        expect(out).toHaveLength(3);
        expect(out.every(c => c.price === null)).toBe(true);
    });

    it.each([
        ['a non-200 answer', () => answer({}, 401)],
        ['a body in another shape', () => answer({ success: false, data: [] })],
        ['a network failure', () => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ETIMEDOUT'); }))],
    ])('returns no candidates on %s', async (_label, arrange) => {
        arrange();
        expect(await aviasalesCandidates(request())).toEqual([]);
    });
});
