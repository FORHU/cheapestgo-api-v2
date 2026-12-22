import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));

import { LOUNGEPAIR_API, LoungePairProvider, PAUSE_MS } from '@/lib/lounges/loungepair';
import { safeLounges } from '@/lib/lounges/normalize';

/**
 * LoungePair's Airport Discovery API, mapped onto our lounges. The entries below are made up in the
 * shape it answers: its terms allow keeping a real answer for 15 minutes, so none is saved here.
 */

const experience = (over: Record<string, unknown> = {}) => ({
    slug: 'example-airport-terminal-1-garden-lounge',
    name: 'Garden Lounge',
    type: 'LOUNGE',
    location: 'Terminal 1 · Airside (after security) · International Departures',
    side: 'airside',
    image: 'https://is.loungepair.com/images-prod/images/garden/1920x1080 Garden 2.jpg?v=1',
    fromPrice: [{ amount: 28, audience: 'ALL', currency: 'USD', durationMinutes: 180 }],
    url: 'https://www.loungepair.com/at/MNL/example-airport-terminal-1-garden-lounge/',
    ...over,
});

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), init);
const tokenAnswer = (value = 'token-1') => json({ access_token: value, refresh_token: 'r', token_type: 'Bearer', expires_in: 3600 });
const airportAnswer = (...lounges: unknown[]) =>
    json({ iata: 'MNL', name: 'Example Airport', city: 'Manila', country: 'Philippines', lounges });

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const calls = (path: string) => fetchMock.mock.calls.filter(([url]) => url.startsWith(`${LOUNGEPAIR_API}${path}`));
const signal = new AbortController().signal;

let provider: LoungePairProvider;
beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    log.warn.mockReset();
    provider = new LoungePairProvider({ clientId: 'id-1', clientSecret: 'secret-1' });
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

/** Answers the token call, and each airport call with the next of `answers`. */
function answerAirports(...answers: Response[]) {
    fetchMock.mockImplementation(async url => (url.endsWith('/auth/token') ? tokenAnswer() : answers.shift() ?? airportAnswer()));
}

describe('asking LoungePair', () => {
    it('swaps the credentials for a token, then asks for the airport in USD with it', async () => {
        answerAirports(airportAnswer(experience()));
        await provider.airportLounges('MNL', signal);

        const [tokenUrl, tokenInit] = fetchMock.mock.calls[0];
        expect(tokenUrl).toBe('https://www.loungepair.com/api/v1/auth/token');
        expect(tokenInit?.method).toBe('POST');
        expect(JSON.parse(String(tokenInit?.body))).toEqual({
            client_id: 'id-1', client_secret: 'secret-1', grant_type: 'client_credentials', scope: 'airports:read',
        });

        const [airportUrl, airportInit] = fetchMock.mock.calls[1];
        expect(airportUrl).toBe('https://www.loungepair.com/api/v1/at/MNL?currency=USD');
        expect(airportInit?.headers).toMatchObject({ Authorization: 'Bearer token-1' });
        expect(airportInit?.signal).toBe(signal);
    });

    it('asks for one token for two airports asked at once, and keeps it for the next', async () => {
        answerAirports();
        await Promise.all([provider.airportLounges('MNL', signal), provider.airportLounges('ICN', signal)]);
        await provider.airportLounges('NRT', signal);
        expect(calls('/auth/token')).toHaveLength(1);
        expect(calls('/at/')).toHaveLength(3);
    });

    it('asks for a new token shortly before the old one runs out', async () => {
        vi.useFakeTimers();
        answerAirports();
        await provider.airportLounges('MNL', signal);
        vi.advanceTimersByTime(59 * 60_000 + 1);
        await provider.airportLounges('MNL', signal);
        expect(calls('/auth/token')).toHaveLength(2);
    });

    it('tries once more with a new token when the old one is refused', async () => {
        answerAirports(new Response(null, { status: 401 }), airportAnswer(experience()));
        expect((await provider.airportLounges('MNL', signal)).lounges).toHaveLength(1);
        expect(calls('/auth/token')).toHaveLength(2);
    });
});

describe('when LoungePair says no', () => {
    it('asks nothing for as long as a spent rate limit says, then asks again', async () => {
        vi.useFakeTimers();
        answerAirports(new Response(null, { status: 429, headers: { 'Retry-After': '30' } }), airportAnswer(experience()));
        await expect(provider.airportLounges('MNL', signal)).rejects.toThrow('/at/MNL answered 429');
        const asked = fetchMock.mock.calls.length;

        await expect(provider.airportLounges('ICN', signal)).rejects.toThrow('not asking yet');
        expect(fetchMock).toHaveBeenCalledTimes(asked);

        vi.advanceTimersByTime(30_000);
        expect((await provider.airportLounges('MNL', signal)).lounges).toHaveLength(1);
    });

    it('waits a minute after refused credentials, and never repeats them in the error', async () => {
        vi.useFakeTimers();
        fetchMock.mockImplementation(async () => json({ error: 'invalid_client' }, { status: 401 }));
        const err = await provider.airportLounges('MNL', signal).catch((e: Error) => e);
        expect(String(err)).toContain('/auth/token answered 401');
        expect(String(err)).not.toContain('secret-1');

        await expect(provider.airportLounges('MNL', signal)).rejects.toThrow('not asking yet');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(PAUSE_MS);
        await expect(provider.airportLounges('MNL', signal)).rejects.toThrow('/auth/token answered 401');
    });

    it('fails, without a pause, when LoungePair is broken', async () => {
        answerAirports(new Response(null, { status: 503 }), airportAnswer(experience()));
        await expect(provider.airportLounges('MNL', signal)).rejects.toThrow('/at/MNL answered 503');
        expect((await provider.airportLounges('MNL', signal)).lounges).toHaveLength(1);
    });
});

describe('what LoungePair answers, as our lounges', () => {
    const answered = async (...entries: unknown[]) => {
        answerAirports(airportAnswer(...entries));
        return (await provider.airportLounges('MNL', signal)).lounges;
    };

    it('maps a lounge, its terminal taken off the front of its location', async () => {
        expect(await answered(experience())).toEqual([{
            id: 'example-airport-terminal-1-garden-lounge',
            name: 'Garden Lounge',
            kind: 'lounge',
            terminal: 'Terminal 1',
            location: 'Airside (after security) · International Departures',
            image: 'https://is.loungepair.com/images-prod/images/garden/1920x1080 Garden 2.jpg?v=1',
            price: { amount: 28, currency: 'USD' },
            serves: 'international',
            access: 'departures',
            url: 'https://www.loungepair.com/at/MNL/example-airport-terminal-1-garden-lounge/',
        }]);
    });

    it('makes lounges the cleaning keeps, the spaces in a photo address encoded', async () => {
        const [lounge] = safeLounges(await answered(experience()));
        expect(lounge.image).toBe('https://is.loungepair.com/images-prod/images/garden/1920x1080%20Garden%202.jpg?v=1');
        expect(lounge.serves).toBe('international');
    });

    it('is no lounges at an airport where it sells none', async () => {
        expect(await answered()).toEqual([]);
    });

    it.each([['LOUNGE', 'lounge'], ['SPA', 'spa'], ['SLEEP', 'sleep'], ['DINING', 'dining'], ['ACTIVITY', 'activity']])(
        'keeps a %s, as a %s',
        async (type, kind) => {
            expect((await answered(experience({ type })))[0].kind).toBe(kind);
        },
    );

    it('leaves out a kind we cannot name', async () => {
        expect(await answered(experience({ type: 'PARKING' }), experience({ slug: 'b', type: 'constructor' }))).toEqual([]);
    });

    it.each([
        ['Terminal 1 · Arrivals hall (landside), after exiting baggage claim · International Arrivals', 'arrivals'],
        ['Terminal 3 · Arrivals hall (landside), after exiting baggage claim · Arrivals', 'arrivals'],
        ['Terminal 2 · Landside (before security) · Departures & Arrivals', 'both'],
        ['Terminal 1 · Airside (after security) · International Departures', 'departures'],
        ['Main Terminal · After security control · Schengen Departures', 'departures'],
        ['Main building', 'departures'],
        [null, 'departures'],
    ])('says who can get to it: %s', async (location, access) => {
        expect((await answered(experience({ location })))[0].access).toBe(access);
    });

    it.each([
        ['Terminal 1 · Arrivals hall (landside), after exiting baggage claim · International Arrivals', 'international'],
        ['Terminal 1 · Airside (after security) · International Departures', 'international'],
        ['Domestic - Concourse A · Airside (after security) · Domestic Departures', 'domestic'],
        ['Terminal 5 · After the security checkpoint · Departures', null],
        ['Terminal 2 · Airside · Domestic & International Departures', null],
        [null, null],
    ])('says whose flights a lounge serves: %s', async (location, serves) => {
        expect((await answered(experience({ location })))[0].serves).toBe(serves);
    });

    it('keeps a location that names no terminal whole, and copes with none', async () => {
        const [whole, none] = await answered(experience({ location: 'Main building' }), experience({ slug: 'b', location: null }));
        expect(whole).toMatchObject({ terminal: null, location: 'Main building' });
        expect(none).toMatchObject({ terminal: null, location: null });
    });

    it("takes the cheapest adult price, never a child's, and none in another currency", async () => {
        const price = (amount: number, audience: string, currency = 'USD') => ({ amount, audience, currency, durationMinutes: 180 });
        const [adult, foreign, unpriced] = await answered(
            experience({ slug: 'a', fromPrice: [price(15, 'CHILD'), price(45, 'ADULT'), price(40, 'ADULT')] }),
            experience({ slug: 'b', fromPrice: [price(41, 'ALL', 'SGD')] }),
            experience({ slug: 'c', fromPrice: [] }),
        );
        expect(adult.price).toEqual({ amount: 40, currency: 'USD' });
        expect(foreign.price).toBeNull();
        expect(unpriced.price).toBeNull();
    });

    it('drops an entry it cannot read, with the fields that failed and what it could read of it', async () => {
        answerAirports(airportAnswer(experience({ url: undefined }), experience({ slug: 'b' }), 42));
        const { lounges, dropped } = await provider.airportLounges('MNL', signal);
        expect(lounges.map(l => l.id)).toEqual(['b']);
        expect(dropped).toEqual([
            { id: 'example-airport-terminal-1-garden-lounge', name: 'Garden Lounge', reason: 'unreadable', detail: 'url' },
            { id: null, name: null, reason: 'unreadable', detail: expect.any(String) },
        ]);
        expect(log.warn).not.toHaveBeenCalled();
    });

    it('drops a kind we cannot name, saying which', async () => {
        answerAirports(airportAnswer(experience({ type: 'PARKING' })));
        expect((await provider.airportLounges('MNL', signal)).dropped).toEqual([
            { id: 'example-airport-terminal-1-garden-lounge', name: 'Garden Lounge', reason: 'unknown_kind', detail: 'PARKING' },
        ]);
    });

    it('says until when it is not asking, and nothing once it may ask again', async () => {
        vi.useFakeTimers();
        expect(provider.pausedUntilDate()).toBeNull();
        answerAirports(new Response(null, { status: 429, headers: { 'Retry-After': '30' } }));
        await expect(provider.airportLounges('MNL', signal)).rejects.toThrow();
        expect(provider.pausedUntilDate()?.getTime()).toBe(Date.now() + 30_000);
        vi.advanceTimersByTime(30_000);
        expect(provider.pausedUntilDate()).toBeNull();
    });

    it('fails on an answer that is no list of lounges, so the service keeps nothing', async () => {
        answerAirports(json({ message: 'maintenance' }));
        await expect(provider.airportLounges('MNL', signal)).rejects.toThrow();
    });
});
