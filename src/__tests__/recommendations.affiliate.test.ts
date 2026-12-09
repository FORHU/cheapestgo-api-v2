import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const cfg = vi.hoisted(() => ({ TRAVELPAYOUTS_API_TOKEN: 'tp-token', TRAVELPAYOUTS_MARKER: '123456', TRAVELPAYOUTS_TRS: '100000' }));
const cache = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/recommendations/cache', () => ({ cacheGetJson: cache.get, cacheSetJson: cache.set, sha256: (s: string) => s }));

import created from './fixtures/travelpayouts-links-create.json';
import { toAffiliateLinks, LINK_CACHE_TTL_SECONDS } from '@/lib/recommendations/affiliate';

const BOOKING = 'https://www.booking.com/searchresults.html?ss=Seoul';
const GYG = 'https://www.getyourguide.com/s/?q=Seoul';

function answer(body: unknown, status = 200) {
    const fetchMock = vi.fn(async () => ({ ok: status === 200, status, json: async () => body }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

beforeEach(() => {
    vi.clearAllMocks();
    cache.get.mockResolvedValue(null);
    cache.set.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe('toAffiliateLinks', () => {
    it('converts every URL in one request, with the account ids and the sub_id', async () => {
        const fetchMock = answer(created);
        await toAffiliateLinks([BOOKING, GYG], 'grok_property');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://api.travelpayouts.com/links/v1/create');
        expect((init.headers as Record<string, string>)['X-Access-Token']).toBe('tp-token');
        expect(JSON.parse(init.body as string)).toEqual({
            trs: 100000, marker: 123456, shorten: true,
            links: [{ url: BOOKING, sub_id: 'grok_property' }, { url: GYG, sub_id: 'grok_property' }],
        });
    });

    it('keeps the links that converted and leaves out the ones that did not', async () => {
        answer(created);
        const links = await toAffiliateLinks([BOOKING, GYG], 'grok_property');
        expect(links.get(BOOKING)).toBe('https://tp.st/AbCdEf12');
        expect(links.has(GYG)).toBe(false);
    });

    it('caches a converted link for a week, and only converted ones', async () => {
        answer(created);
        await toAffiliateLinks([BOOKING, GYG], 'grok_property');
        expect(cache.set).toHaveBeenCalledTimes(1);
        expect(cache.set).toHaveBeenCalledWith(`tp:link:v1:${BOOKING}|grok_property`, 'https://tp.st/AbCdEf12', LINK_CACHE_TTL_SECONDS);
        expect(LINK_CACHE_TTL_SECONDS).toBe(604_800);
    });

    it('does not call Travelpayouts for links it already has', async () => {
        cache.get.mockResolvedValue('https://tp.st/cached');
        const fetchMock = answer(created);
        const links = await toAffiliateLinks([BOOKING], 'grok_property');
        expect(links.get(BOOKING)).toBe('https://tp.st/cached');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
        ['a non-200 answer', () => answer({}, 500)],
        ['a reply of another length', () => answer({ result: { links: [created.result.links[0]] } })],
        ['a network failure', () => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNRESET'); }))],
    ])('converts nothing on %s', async (_label, arrange) => {
        arrange();
        expect((await toAffiliateLinks([BOOKING, GYG], 'grok_property')).size).toBe(0);
    });
});
