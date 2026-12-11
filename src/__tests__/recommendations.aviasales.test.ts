import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    TRAVELPAYOUTS_API_TOKEN: 'tp-token',
    TRAVELPAYOUTS_MARKER: '123456',
    TRAVELPAYOUTS_TRS: '100000' as string | undefined,
    TRAVELPAYOUTS_PROGRAMS: undefined as string | undefined,
}));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import fares from './fixtures/aviasales-graphql-fares-mnl-sel.json';
import { MAX_FARES, aviasalesCandidates } from '@/lib/recommendations/candidates/aviasales';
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

/** What the builder sent: the GraphQL query and its variables, and the request's headers. */
function sent(fetchMock: ReturnType<typeof answer>) {
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    return { url: String(url), init, body: JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> } };
}

type Fare = (typeof fares.data.fares)[number];
const withFares = (list: Fare[]) => ({ data: { fares: list } });

beforeEach(() => { cfg.TRAVELPAYOUTS_TRS = '100000'; cfg.TRAVELPAYOUTS_PROGRAMS = undefined; });
afterEach(() => vi.unstubAllGlobals());

describe('aviasalesCandidates', () => {
    it('turns cached fares into Travelpayouts flight candidates with a "from" price', async () => {
        answer(fares);
        const out = await aviasalesCandidates(request());
        expect(out[0]).toEqual({
            kind: 'flight', source: 'partner', network: 'travelpayouts', title: '5J188 MNL → SEL', brand: 'Aviasales',
            facts: { stops: 0, durationMinutes: 255, departAt: '2027-01-10T00:35:00+08:00', returnAt: '2027-01-17T07:00:00+09:00' },
            // the outbound flight's length, worked out from its own times across the time zones
            flight: {
                departAt: '2027-01-10T00:35:00+08:00', arriveAt: '2027-01-10T05:50:00+09:00', stops: 0, durationMinutes: 255,
                airline: { code: '5J', name: 'Cebu Pacific' }, flightNumber: '5J188',
            },
            price: { amount: 182, currency: 'USD', basis: 'from' },
            target: { type: 'external', url: 'https://www.aviasales.com/search/MNL1001SEL17011?t=5J17999&expected_price=182' },
        });
    });

    it("offers each flight once, at the cheapest agency's fare, cheapest first", async () => {
        answer(fares);
        const out = await aviasalesCandidates(request());
        // 5J188 comes from two agencies, at $190 and $182
        expect(out.map(c => c.title)).toEqual(['5J188 MNL → SEL', '7C2302 MNL → SEL', 'KE623 MNL → SEL']);
        expect(out.map(c => c.price?.amount)).toEqual([182, 214, 260]);
    });

    it("counts the outbound flight's stops and length, not the return's", async () => {
        answer(fares);
        const [, , connecting] = await aviasalesCandidates(request());
        expect(connecting.flight).toMatchObject({ departAt: '2027-01-10T23:35:00+08:00', stops: 1, durationMinutes: 410 });
    });

    it('names an airline it does not know by its code', async () => {
        answer(withFares([{ ...fares.data.fares[2], main_airline: 'X9' }]));
        const [c] = await aviasalesCandidates(request());
        expect(c.flight?.airline).toEqual({ code: 'X9', name: 'X9' });
    });

    it('offers at most MAX_FARES flights', async () => {
        const many = Array.from({ length: MAX_FARES + 5 }, (_, i): Fare => ({
            ...fares.data.fares[2],
            value: 200 + i,
            ticket_link: `/MNL1001SEL17011?t=7C${i}`,
            segments: [{ ...fares.data.fares[2].segments[0], flight_legs: [{ flight_number: String(3000 + i) }] }],
        }));
        answer(withFares(many));
        const out = await aviasalesCandidates(request());
        expect(out).toHaveLength(MAX_FARES);
        expect(out[0].price?.amount).toBe(200);
    });

    it('asks Aviasales when TRAVELPAYOUTS_PROGRAMS names it', async () => {
        cfg.TRAVELPAYOUTS_PROGRAMS = 'Trip.com, Aviasales';
        answer(fares);
        expect(await aviasalesCandidates(request())).toHaveLength(3);
    });

    it("asks for every fare on the trip's exact dates, in its currency, with the token in a header", async () => {
        const fetchMock = answer(fares);
        await aviasalesCandidates(request());
        const { url, init, body } = sent(fetchMock);
        expect(url).toBe('https://api.travelpayouts.com/graphql/v1/query');
        expect(init.method).toBe('POST');
        expect(body.query).toContain('prices_round_trip');
        expect(body.query).toContain('grouping: NONE');
        expect(body.variables).toEqual({
            params: { origin: 'MNL', destination: 'SEL', depart_dates: ['2027-01-10'], return_dates: ['2027-01-17'] },
            currency: 'usd',
        });
        expect((init.headers as Record<string, string>)['X-Access-Token']).toBe('tp-token');
        expect(String(init.body)).not.toContain('tp-token');
    });

    it('asks for one-way fares on a trip with no return date', async () => {
        const fetchMock = answer(withFares([]));
        await aviasalesCandidates(request({ returnDate: undefined }));
        const { body } = sent(fetchMock);
        expect(body.query).toContain('prices_one_way');
        expect(body.variables.params).toEqual({ origin: 'MNL', destination: 'SEL', depart_dates: ['2027-01-10'] });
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

    it('drops the price of fares quoted in another currency', async () => {
        answer(withFares(fares.data.fares.map(f => ({ ...f, currency: 'php' }))));
        const out = await aviasalesCandidates(request());
        expect(out).toHaveLength(3);
        expect(out.every(c => c.price === null)).toBe(true);
    });

    it.each([
        ['a non-200 answer', () => answer({}, 401)],
        // GraphQL reports a bad query with a 200, errors and no data
        ['a GraphQL error', () => answer({ errors: [{ message: 'Cannot query field' }], data: null })],
        ['a body in another shape', () => answer({ data: { prices: [] } })],
        ['a network failure', () => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ETIMEDOUT'); }))],
    ])('returns no candidates on %s', async (_label, arrange) => {
        arrange();
        expect(await aviasalesCandidates(request())).toEqual([]);
    });
});
