import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const cfg = vi.hoisted(() => ({ GOOGLE_PLACES_API_KEY: 'test-key' as string | undefined }));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/services/hotels.service', () => ({ HotelsService: class {} }));
vi.mock('@/services/destinations.service', () => ({ DestinationsService: class {} }));
vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/hotels/contentPatches', () => ({ fetchHotelContentPatches: vi.fn() }));
vi.mock('@/lib/hotels/travelgatex', () => ({ resolveTgxDestinationCode: vi.fn() }));
vi.mock('@/lib/hotels/search', () => ({ getInstantHotelCatalog: vi.fn(), runTgxSearch: vi.fn() }));
vi.mock('@/lib/google/places', () => ({ getPlaceDetails: vi.fn(), geocode: vi.fn() }));

const store = vi.hoisted(() => ({ map: new Map<string, string>() }));
vi.mock('@/lib/redis', () => ({
    redis: {
        get:   vi.fn(async (k: string) => store.map.get(k) ?? null),
        setex: vi.fn(async (k: string, _ttl: number, v: string) => { store.map.set(k, v); }),
    },
}));

import { HotelsController } from '@/controllers/hotels.controller';
import { ZodError } from 'zod';
import { AppError } from '@/middleware/error.middleware';
import { logger } from '@/lib/logger';

// The cache is real as far as these tests are concerned, so it has to be emptied between
// them: a leftover answer short-circuits the Google call a failure test is trying to provoke.
beforeEach(() => { store.map.clear(); });

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const place = (id: string, rating = 4.5) => ({
    name: `P ${id}`, place_id: id, types: ['restaurant'], rating, user_ratings_total: 10, vicinity: 'x',
    geometry: { location: { lat: 1, lng: 2 } },
});

async function call(query: Record<string, string> = { lat: '1', lng: '2', category: 'cafe' }) {
    const res = { json: vi.fn() };
    const next = vi.fn();
    const req = { query };
    await new HotelsController().nearbyPlaces(req as any, res as any, next);
    return { res, next };
}

function expectNoKeyLeak(next: ReturnType<typeof vi.fn>) {
    const logged = [logger.error, logger.warn, logger.info, logger.debug].flatMap((fn) => (fn as any).mock.calls);
    expect(JSON.stringify(logged)).not.toContain('test-key');
    expect(JSON.stringify(next.mock.calls.map((c) => [(c[0] as Error).message, (c[0] as AppError).code]))).not.toContain('test-key');
}

describe('GET /hotels/nearby failure reporting', () => {
    beforeEach(() => { cfg.GOOGLE_PLACES_API_KEY = 'test-key'; vi.clearAllMocks(); });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('returns an empty list when Google says ZERO_RESULTS for every type', async () => {
        vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => json({ status: 'ZERO_RESULTS', results: [] })));
        const { res, next } = await call();
        expect(next).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith({ features: [] });
    });

    it('returns mapped features on the happy path', async () => {
        vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => json({ status: 'OK', results: [place('a'), place('b', 2)] })));
        const { res } = await call();
        const body = res.json.mock.calls[0][0];
        expect(body.features).toHaveLength(1);
        expect(body.features[0].properties.place_id).toBe('a');
    });

    it('answers 502 without Google text when one type is over quota', async () => {
        let n = 0;
        vi.stubGlobal('fetch', vi.fn().mockImplementation(async () =>
            ++n === 1 ? json({ status: 'OVER_QUERY_LIMIT', error_message: 'secret quota text' }) : json({ status: 'OK', results: [place('a')] })));
        const { res, next } = await call();
        expect(res.json).not.toHaveBeenCalled();
        const err = next.mock.calls[0][0] as AppError;
        expect(err).toBeInstanceOf(AppError);
        expect(err.statusCode).toBe(502);
        expect(err.code).toBe('UPSTREAM_ERROR');
        expect(err.message).not.toMatch(/OVER_QUERY_LIMIT|secret|quota/i);
        expect(logger.warn).toHaveBeenCalledWith('[hotels/nearby] upstream failure', { message: 'Google Places status OVER_QUERY_LIMIT' });
        expectNoKeyLeak(next);
    });

    it('logs REQUEST_DENIED as an error and answers 502', async () => {
        vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => json({ status: 'REQUEST_DENIED', error_message: 'bad key' })));
        const { next } = await call();
        expect(logger.error).toHaveBeenCalledWith('[hotels/nearby] Google REQUEST_DENIED', { status: 'REQUEST_DENIED', error_message: 'bad key' });
        expect((next.mock.calls[0][0] as AppError).statusCode).toBe(502);
        expectNoKeyLeak(next);
    });

    it('answers 502 when fetch itself fails', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
        const { next } = await call();
        expect((next.mock.calls[0][0] as AppError).statusCode).toBe(502);
    });

    it('answers 502 when Google returns an HTTP error', async () => {
        vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('boom', { status: 500 })));
        const { next } = await call();
        const err = next.mock.calls[0][0] as AppError;
        expect(err).toBeInstanceOf(AppError);
        expect(err.statusCode).toBe(502);
        expect(logger.warn).toHaveBeenCalledWith('[hotels/nearby] upstream failure', { message: 'Google Places HTTP 500' });
        expectNoKeyLeak(next);
    });

    it('passes a ZodError to next for an invalid query', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const { next } = await call({ lng: '2' });
        expect(next.mock.calls[0][0]).toBeInstanceOf(ZodError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('answers 503 when the API key is missing', async () => {
        cfg.GOOGLE_PLACES_API_KEY = undefined;
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const { res, next } = await call();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalled();
        const err = next.mock.calls[0][0] as AppError;
        expect(err.statusCode).toBe(503);
        expect(err.code).toBe('UPSTREAM_UNAVAILABLE');
        expect(logger.error).toHaveBeenCalled();
    });
});

describe('GET /hotels/nearby cost and attribution', () => {
    beforeEach(() => { cfg.GOOGLE_PLACES_API_KEY = 'test-key'; store.map.clear(); vi.clearAllMocks(); });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('asks Google once for an area, then answers the same question from cache', async () => {
        // Each call is one Google Nearby Search per type, and nothing was cached: a property
        // page spent four, and every category chip spent more. The places around a hotel do
        // not move between one visitor and the next.
        const fetchMock = vi.fn(async () => json({ status: 'OK', results: [place('a')] }));
        vi.stubGlobal('fetch', fetchMock);

        const first = await call({ lat: '1', lng: '2', category: 'cafe' });
        const asked = fetchMock.mock.calls.length;
        expect(asked).toBeGreaterThan(0);
        expect(first.res.json).toHaveBeenCalled();

        const second = await call({ lat: '1', lng: '2', category: 'cafe' });
        expect(fetchMock.mock.calls.length).toBe(asked);
        expect(second.res.json.mock.calls[0][0]).toEqual(first.res.json.mock.calls[0][0]);
    });

    it('shares one answer between hotels a few doors apart', async () => {
        // Keyed on coordinates rounded to ~110m against a 3km radius, so neighbours do not
        // each buy their own copy of the same four searches.
        const fetchMock = vi.fn(async () => json({ status: 'OK', results: [place('a')] }));
        vi.stubGlobal('fetch', fetchMock);

        await call({ lat: '14.55090', lng: '121.05030', category: 'cafe' });
        const asked = fetchMock.mock.calls.length;
        await call({ lat: '14.55094', lng: '121.05032', category: 'cafe' });
        expect(fetchMock.mock.calls.length).toBe(asked);
    });

    it('carries the photo credit and a way back to Google Maps', async () => {
        // Google requires the author to be credited wherever one of its photos is shown, and
        // the viewer to be able to reach the original. Both used to be dropped here, so no
        // client could credit anyone — while both showed the photos anyway.
        const credited = {
            ...place('a'),
            photos: [{ photo_reference: 'ref-1', html_attributions: ['<a href="https://maps.google.com/x">Ana</a>'] }],
        };
        vi.stubGlobal('fetch', vi.fn(async () => json({ status: 'OK', results: [credited] })));

        const { res } = await call({ lat: '1', lng: '2', category: 'cafe' });
        const props = (res.json.mock.calls[0][0] as any).features[0].properties;

        expect(props.photoReference).toBe('ref-1');
        expect(props.photoAttributions).toEqual(['<a href="https://maps.google.com/x">Ana</a>']);
        expect(props.mapsUri).toBe('https://www.google.com/maps/place/?q=place_id:a');
    });

    it('leaves the credit an empty list when Google sent no photo', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => json({ status: 'OK', results: [place('a')] })));
        const { res } = await call({ lat: '1', lng: '2', category: 'cafe' });
        const props = (res.json.mock.calls[0][0] as any).features[0].properties;
        expect(props.photoReference).toBeNull();
        expect(props.photoAttributions).toEqual([]);
    });
});
