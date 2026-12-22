import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const budget = vi.hoisted(() => ({ take: vi.fn(async () => true), answered: vi.fn() }));
vi.mock('@/lib/referrals/rateLimit', () => ({
    takeTravelpayoutsCall: budget.take,
    travelpayoutsAnswered: budget.answered,
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import oneWay from './fixtures/aviasales-graphql-prices-mnl-icn.json';
import roundTrip from './fixtures/aviasales-graphql-prices-icn-nrt-return.json';
import {
    AviasalesError, AviasalesProvider, aviasalesDataFares, aviasalesDeepLink, aviasalesSearchPath, withAdults,
} from '@/lib/referrals/aviasales';
import { ReferralFlightSearch } from '@/lib/referrals/types';

const search = (over: Record<string, unknown> = {}) => ReferralFlightSearch.parse({
    origin: 'MNL', destination: 'ICN', departureDate: '2027-01-12', returnDate: null,
    adults: 1, children: 0, infants: 0, cabinClass: 'economy', currency: 'usd', ...over,
});

function answer(body: unknown, status = 200, headers: Record<string, string> = {}) {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status, headers }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}
const sent = (fetchMock: ReturnType<typeof answer>) => {
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    return { url, init, body: JSON.parse(String(init.body)) as { query: string; variables: { params: Record<string, unknown>; currency: string } } };
};
const signal = () => new AbortController().signal;

beforeEach(() => { budget.take.mockReset(); budget.take.mockResolvedValue(true); budget.answered.mockReset(); });
afterEach(() => vi.unstubAllGlobals());

describe('aviasalesDataFares', () => {
    it('asks the Data API for the one-way search: route, date, cabin and currency, with the token', async () => {
        const fetchMock = answer(oneWay);
        await aviasalesDataFares(search(), 'tp-token', signal());
        const { url, init, body } = sent(fetchMock);
        expect(url).toBe('https://api.travelpayouts.com/graphql/v1/query');
        expect((init.headers as Record<string, string>)['X-Access-Token']).toBe('tp-token');
        expect(body.query).toContain('prices_one_way');
        expect(body.query).toContain('limit: 400');
        expect(body.variables).toEqual({
            params: { origin: 'MNL', destination: 'ICN', depart_dates: ['2027-01-12'], trip_class: 'Y' },
            currency: 'usd',
        });
    });

    it('asks for both dates on a round trip, and maps each cabin to its trip class', async () => {
        const fetchMock = answer(roundTrip);
        await aviasalesDataFares(search({ origin: 'ICN', destination: 'NRT', returnDate: '2027-01-16', cabinClass: 'business' }), 't', signal());
        const { body } = sent(fetchMock);
        expect(body.query).toContain('prices_round_trip');
        expect(body.variables.params).toEqual({
            origin: 'ICN', destination: 'NRT', depart_dates: ['2027-01-12'], return_dates: ['2027-01-16'], trip_class: 'C',
        });
        answer(oneWay);
        await aviasalesDataFares(search({ cabinClass: 'premium_economy' }), 't', signal());
        expect(sent(vi.mocked(fetch) as unknown as ReturnType<typeof answer>).body.variables.params.trip_class).toBe('W');
    });

    it('turns each fare into its flights, leg by leg, with when it was found', async () => {
        answer(oneWay);
        const [first] = await aviasalesDataFares(search(), 't', signal());
        expect(first).toEqual({
            partner: 'aviasales',
            id: 'UO|UO535@2027-01-12T20:40:00+08:00|UO616@2027-01-13T01:15:00+08:00',
            price: { amount: 164.53, currency: 'USD' },
            mainAirline: 'UO',
            slices: [{
                departureAt: '2027-01-12T20:40:00+08:00',
                arrivalAt: '2027-01-13T05:30:00+09:00',
                legs: [
                    expect.objectContaining({ origin: 'MNL', destination: 'HKG', airline: 'UO', flightNumber: 'UO535' }),
                    expect.objectContaining({ origin: 'HKG', destination: 'ICN', airline: 'UO', flightNumber: 'UO616' }),
                ],
            }],
            totalDurationMinutes: 470,
            foundAt: new Date(1797179977 * 1000).toISOString(),
            ticketPath: expect.stringMatching(/^\/MNL1201ICN1\?t=/),
            cabinClass: 'economy',
        });
    });

    it('reads the round trip as two directions', async () => {
        answer(roundTrip);
        const [fare] = await aviasalesDataFares(search({ origin: 'ICN', destination: 'NRT', returnDate: '2027-01-16' }), 't', signal());
        expect(fare.slices).toHaveLength(2);
        expect(fare.slices[0].legs.map(l => l.flightNumber)).toEqual(['KE739', 'GK230']);
        expect(fare.slices[1].legs.map(l => `${l.origin}-${l.destination}`)).toEqual(['NRT-ICN']);
    });

    it('leaves out a fare it cannot read, and keeps the rest', async () => {
        const [good, ...rest] = oneWay.data.fares;
        answer({ data: { fares: [{ ...good, segments: [] }, ...rest] } });
        expect(await aviasalesDataFares(search(), 't', signal())).toHaveLength(rest.length);
    });

    it('throws when Aviasales refuses, answers a GraphQL error, or the budget is spent', async () => {
        answer({ message: 'nope' }, 401);
        await expect(aviasalesDataFares(search(), 't', signal())).rejects.toBeInstanceOf(AviasalesError);

        answer({ errors: [{ message: 'limit must be equal or less than 400' }] });
        await expect(aviasalesDataFares(search(), 't', signal())).rejects.toBeInstanceOf(AviasalesError);

        const fetchMock = answer(oneWay);
        budget.take.mockResolvedValue(false);
        await expect(aviasalesDataFares(search(), 't', signal())).rejects.toBeInstanceOf(AviasalesError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('tells the budget what Travelpayouts said about its limit', async () => {
        answer(oneWay, 200, { 'x-rate-limit-remaining': '12' });
        await aviasalesDataFares(search(), 't', signal());
        expect(budget.answered).toHaveBeenCalledWith(200, expect.any(Headers));
    });
});

describe('links', () => {
    it('opens a fare on aviasales.com with our marker', () => {
        expect(aviasalesDeepLink('/MNL1201ICN1?t=abc&expected_price=164', '123456'))
            .toBe('https://www.aviasales.com/search/MNL1201ICN1?t=abc&expected_price=164&marker=123456');
    });

    it("writes an adults-only search's count into the fare's path, and leaves it alone with children", () => {
        expect(withAdults('/MNL1201ICN1?t=abc', { adults: 3, children: 0, infants: 0 })).toBe('/MNL1201ICN3?t=abc');
        expect(withAdults('/ICN1201NRT16011?t=x', { adults: 2, children: 0, infants: 0 })).toBe('/ICN1201NRT16012?t=x');
        expect(withAdults('/MNL1201ICN1?t=abc', { adults: 2, children: 1, infants: 0 })).toBe('/MNL1201ICN1?t=abc');
        expect(withAdults('/odd-path?t=abc', { adults: 2, children: 0, infants: 0 })).toBe('/odd-path?t=abc');
    });

    it("builds Aviasales' own search path for a route", () => {
        expect(aviasalesSearchPath({ origin: 'MNL', destination: 'ICN', departureDate: '2027-01-12', returnDate: null, adults: 2 }))
            .toBe('/MNL1201ICN2');
        expect(aviasalesSearchPath({ origin: 'ICN', destination: 'NRT', departureDate: '2027-01-12', returnDate: '2027-01-16', adults: 1 }))
            .toBe('/ICN1201NRT16011');
    });
});

describe('AviasalesProvider', () => {
    it('uses the Data API in data mode and builds links with its marker', async () => {
        answer(oneWay);
        const provider = new AviasalesProvider('t', '999', 'data');
        const fares = await provider.searchFlights(search(), signal());
        expect(fares.length).toBeGreaterThan(0);
        expect(provider.buildDeepLink(fares[0])).toMatch(/^https:\/\/www\.aviasales\.com\/search\/MNL1201ICN1\?.*marker=999$/);
    });

    it('answers nothing in search mode until the Flight Search API is built', async () => {
        const fetchMock = answer(oneWay);
        await expect(new AviasalesProvider('t', '999', 'search').searchFlights(search(), signal()))
            .rejects.toThrow(/not built yet/);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
