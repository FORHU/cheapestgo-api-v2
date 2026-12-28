import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.mock('@/config', () => ({ config: { GOOGLE_PLACES_API_KEY: 'test-key' } }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('@/middleware/rate-limit.middleware', () => ({ photosRateLimit: (_q: unknown, _r: unknown, n: () => void) => n() }));

import photosRouter from '@/routes/photos.route';

/**
 * GET /photos/destination: a photo of a place by name or airport code. Where none is found it
 * answers a grey placeholder, or with fallback=404 a 404, so a page can show a photo of its own.
 */

const realFetch = globalThis.fetch;
let server: Server;
let base: string;

beforeAll(async () => {
    const app = express();
    app.use('/photos', photosRouter);
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
afterEach(() => { globalThis.fetch = realFetch; });

/** Google and Wikipedia both find nothing; calls to this test server go through. */
function nothingFound() {
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith(base)) return realFetch(input, init);
        if (url.includes('maps.googleapis.com')) return new Response(JSON.stringify({ status: 'ZERO_RESULTS', results: [] }));
        return new Response(JSON.stringify({}));
    }) as typeof fetch;
}

describe('GET /photos/destination', () => {
    it('answers the placeholder when nothing is found', async () => {
        nothingFound();
        const res = await fetch(`${base}/photos/destination?q=${encodeURIComponent('Nowhere Town one')}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('image/svg+xml');
    });

    it('answers 404 instead with fallback=404, for a query and for an airport code', async () => {
        nothingFound();
        const byName = await fetch(`${base}/photos/destination?q=${encodeURIComponent('Nowhere Town two')}&fallback=404`);
        expect(byName.status).toBe(404);
        const unknownCode = await fetch(`${base}/photos/destination?iata=ZZZ&fallback=404`);
        expect(unknownCode.status).toBe(404);
    });

    it('answers 404 from the cache of a miss too', async () => {
        nothingFound();
        const q = encodeURIComponent('Nowhere Town three');
        await fetch(`${base}/photos/destination?q=${q}`);
        const again = await fetch(`${base}/photos/destination?q=${q}&fallback=404`);
        expect(again.status).toBe(404);
    });
});

describe('GET /photos/destination/credit', () => {
    it("names Google's photographer for the photo the same query serves, and says so of nothing for a miss", async () => {
        globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            if (url.startsWith(base)) return realFetch(input, init);
            if (url.includes('textsearch')) {
                return new Response(JSON.stringify({ status: 'OK', results: [{ photos: [{
                    photo_reference: 'ref-1',
                    html_attributions: ['<a href="https://maps.google.com/maps/contrib/9">Lea Santos</a>'],
                }] }] }));
            }
            return new Response(JSON.stringify({}));
        }) as typeof fetch;

        const res = await fetch(`${base}/photos/destination/credit?q=${encodeURIComponent('Clark International Airport')}`);
        expect(await res.json()).toEqual({
            credit: { name: 'Lea Santos', url: 'https://maps.google.com/maps/contrib/9', source: 'google', license: null },
        });

        nothingFound();
        const miss = await fetch(`${base}/photos/destination/credit?q=${encodeURIComponent('Nowhere Town four')}`);
        expect(await miss.json()).toEqual({ credit: null });
    });

    it('does not use a Google photo that comes without an attribution', async () => {
        globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            if (url.startsWith(base)) return realFetch(input, init);
            if (url.includes('textsearch')) return new Response(JSON.stringify({ status: 'OK', results: [{ photos: [{ photo_reference: 'ref-2' }] }] }));
            return new Response(JSON.stringify({}));
        }) as typeof fetch;
        const res = await fetch(`${base}/photos/destination?q=${encodeURIComponent('Uncredited place')}&fallback=404`);
        expect(res.status).toBe(404);
    });

    it('credits a Wikimedia photo with its author and licence', async () => {
        globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            if (url.startsWith(base)) return realFetch(input, init);
            if (url.includes('maps.googleapis.com')) return new Response(JSON.stringify({ status: 'ZERO_RESULTS', results: [] }));
            if (url.includes('generator=search')) {
                return new Response(JSON.stringify({ query: { pages: { 1: { thumbnail: { source: 'https://upload.wikimedia.org/x.jpg' }, pageimage: 'X.jpg' } } } }));
            }
            return new Response(JSON.stringify({ query: { pages: { 2: { imageinfo: [{
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:X.jpg',
                extmetadata: { Artist: { value: 'Jo Cruz' }, LicenseShortName: { value: 'CC BY-SA 4.0' } },
            }] } } } }));
        }) as typeof fetch;
        const res = await fetch(`${base}/photos/destination/credit?q=${encodeURIComponent('Wiki only place')}`);
        expect(await res.json()).toEqual({
            credit: { name: 'Jo Cruz', url: 'https://commons.wikimedia.org/wiki/File:X.jpg', source: 'wikimedia', license: 'CC BY-SA 4.0' },
        });
    });
});
