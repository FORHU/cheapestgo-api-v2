import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    PARTNERIZE_APPLICATION_KEY: 'app-key' as string | undefined,
    PARTNERIZE_USER_API_KEY: 'user-key' as string | undefined,
    PARTNERIZE_PUBLISHER_ID: '1100l42' as string | undefined,
    PARTNERIZE_SKIP_CREATIVES: [] as string[],
}));
const warn = vi.hoisted(() => vi.fn());
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn, error: vi.fn() } }));

import {
    autoBannerFor, autoBannersOfSize, fetchPartnerizeBanners, partnerizeConfigured, toAutoBanners, type AutoBanner,
} from '@/lib/recommendations/partnerizeBanners';

const MY = { market: 'MY' as const, camref: '1011lMy' };
const GLOBAL = { market: 'global' as const, camref: '1011lGl' };
const NOW = Date.parse('2026-12-14T00:00:00Z');

/** One creative as Partnerize lists it: a 728×90 JPEG banner, active, with no dates. */
const creative = (extra: Record<string, unknown> = {}) => ({
    creative_id: '1011l500',
    active: 'y',
    creative_type_id: 1,
    width: 728,
    height: 90,
    description: 'Hotel deals in Malaysia',
    advertiser_reference: 'MY hotels Q4',
    start_date_time: '',
    end_date_time: '',
    created_at: '2026-11-01 08:00:00',
    creative_items: [{ content_type: 'image/jpeg', img_url: 'https://console.partnerize.com/upload/a.jpg' }],
    ...extra,
});

describe('partnerizeConfigured', () => {
    beforeEach(() => {
        cfg.PARTNERIZE_APPLICATION_KEY = 'app-key';
        cfg.PARTNERIZE_USER_API_KEY = 'user-key';
        cfg.PARTNERIZE_PUBLISHER_ID = '1100l42';
    });

    it('needs both keys and the publisher id', () => {
        expect(partnerizeConfigured()).toBe(true);
        for (const key of ['PARTNERIZE_APPLICATION_KEY', 'PARTNERIZE_USER_API_KEY', 'PARTNERIZE_PUBLISHER_ID'] as const) {
            const kept = cfg[key];
            cfg[key] = '';
            expect(partnerizeConfigured()).toBe(false);
            cfg[key] = kept;
        }
    });
});

describe('toAutoBanners', () => {
    it("links a banner through the campaign's camref and its creative, and shows Partnerize's image of it", () => {
        const { banners, skipped } = toAutoBanners(MY, [creative()], NOW);
        expect(skipped).toEqual([]);
        expect(banners).toEqual([{
            camref: '1011lMy',
            creativeId: '1011l500',
            shape: 'wide',
            href: 'https://prf.hn/click/camref:1011lMy/creativeref:1011l500',
            image: {
                src: 'https://creative.prf.hn/source/camref:1011lMy/creativeref:1011l500',
                width: 728, height: 90, alt: 'Hotel deals in Malaysia',
            },
            startsAt: null,
            endsAt: null,
            addedAt: Date.parse('2026-11-01T08:00:00Z'),
        }]);
    });

    it('reads a creative wrapped the way the v1 API wraps it, and numbers sent as strings', () => {
        const { banners } = toAutoBanners(MY, [{ creative: creative({ creative_id: 1011500, width: '1200', height: '628' }) }], NOW);
        expect(banners[0]).toMatchObject({ creativeId: '1011500', shape: 'large', image: { width: 1200, height: 628 } });
    });

    it('calls a banner at least three times as wide as it is tall wide, and one at least half again as wide large', () => {
        const shapes = toAutoBanners(MY, [
            creative({ creative_id: 'a', width: 970, height: 250 }),
            creative({ creative_id: 'b', width: 1200, height: 628 }),
            creative({ creative_id: 'c', width: 600, height: 400 }),
        ], NOW).banners.map(b => [b.creativeId, b.shape]);
        expect(shapes).toEqual([['a', 'wide'], ['b', 'large'], ['c', 'large']]);
    });

    it('leaves out what no slot can show, and says why', () => {
        const { banners, skipped } = toAutoBanners(MY, [
            creative({ creative_id: 'text', creative_items: [], width: 0, height: 0 }),
            creative({ creative_id: 'html', creative_items: [{ content_type: 'text/html' }] }),
            creative({ creative_id: 'off', active: 'n' }),
            creative({ creative_id: 'square', width: 250, height: 250 }),
            creative({ creative_id: 'tall', width: 160, height: 600 }),
            creative({ creative_id: 'huge', width: 3000, height: 600 }),
            creative({ creative_id: 'ended', end_date_time: '2026-12-01 00:00:00' }),
            { not: 'a creative' },
        ], NOW);
        expect(banners).toEqual([]);
        expect(skipped).toEqual([
            { creativeId: 'text', reason: 'not an image' },
            { creativeId: 'html', reason: 'not an image' },
            { creativeId: 'off', reason: 'inactive' },
            { creativeId: 'square', reason: 'neither landscape nor an ad size (250×250)' },
            { creativeId: 'tall', reason: 'neither landscape nor an ad size (160×600)' },
            { creativeId: 'huge', reason: 'too large (3000×600)' },
            { creativeId: 'ended', reason: 'ended 2026-12-01' },
            { creativeId: '?', reason: 'unexpected shape' },
        ]);
    });

    it('keeps an ad size that is not landscape, such as a medium rectangle or a half page, for the ad slots alone', () => {
        const shapes = toAutoBanners(MY, [
            creative({ creative_id: 'rect', width: 300, height: 250 }),
            creative({ creative_id: 'half', width: 300, height: 600 }),
            creative({ creative_id: 'phone', width: 320, height: 50 }),
        ], NOW).banners.map(b => [b.creativeId, b.shape]);
        expect(shapes).toEqual([['rect', 'other'], ['half', 'other'], ['phone', 'wide']]);
    });

    it('leaves out a creative PARTNERIZE_SKIP_CREATIVES names, such as one in the wrong language', () => {
        cfg.PARTNERIZE_SKIP_CREATIVES = ['english-one'];
        try {
            const { banners, skipped } = toAutoBanners(MY, [
                creative({ creative_id: 'english-one' }),
                creative({ creative_id: 'korean-one' }),
            ], NOW);
            expect(banners.map(b => b.creativeId)).toEqual(['korean-one']);
            expect(skipped).toEqual([{ creativeId: 'english-one', reason: 'left out by PARTNERIZE_SKIP_CREATIVES' }]);
        } finally {
            cfg.PARTNERIZE_SKIP_CREATIVES = [];
        }
    });

    it('takes an image by its file name when Partnerize gives no content type', () => {
        const { banners } = toAutoBanners(MY, [creative({ creative_items: [{ filename: 'leaderboard.PNG' }] })], NOW);
        expect(banners).toHaveLength(1);
    });

    it('keeps one not started yet, with its dates, for the page to show when it starts', () => {
        const { banners } = toAutoBanners(MY, [creative({
            start_date_time: '2026-12-20 00:00:00', end_date_time: '2027-01-05 23:59:59',
        })], NOW);
        expect(banners[0]).toMatchObject({
            startsAt: Date.parse('2026-12-20T00:00:00Z'),
            endsAt: Date.parse('2027-01-05T23:59:59Z'),
            addedAt: Date.parse('2026-12-20T00:00:00Z'),
        });
    });

    it('describes a banner by its description, else its reference, else as Traveloka', () => {
        const alts = toAutoBanners(MY, [
            creative({ creative_id: 'a', description: '  ' }),
            creative({ creative_id: 'b', description: null, advertiser_reference: null }),
            creative({ creative_id: 'c', description: 'x'.repeat(200) }),
        ], NOW).banners.map(b => b.image.alt);
        expect(alts).toEqual(['MY hotels Q4', 'Traveloka', 'x'.repeat(120)]);
    });
});

describe('autoBannerFor', () => {
    const auto = (creativeId: string, extra: Partial<AutoBanner> = {}): AutoBanner => ({
        camref: MY.camref, creativeId, shape: 'wide',
        href: `https://prf.hn/click/camref:${MY.camref}/creativeref:${creativeId}`,
        image: { src: `https://creative.prf.hn/source/camref:${MY.camref}/creativeref:${creativeId}`, width: 728, height: 90, alt: creativeId },
        startsAt: null, endsAt: null, addedAt: 0,
        ...extra,
    });
    const shown = (slot: 'landing' | 'hotel_search' | 'flight_search', banners: AutoBanner[], campaign: { camref: string } = MY) =>
        autoBannerFor(slot, campaign, banners, NOW)?.image.alt ?? null;

    it("gives the page what it shows: the banner's link and image", () => {
        expect(autoBannerFor('hotel_search', MY, [auto('a')], NOW)).toEqual({
            href: 'https://prf.hn/click/camref:1011lMy/creativeref:a',
            image: { src: 'https://creative.prf.hn/source/camref:1011lMy/creativeref:a', width: 728, height: 90, alt: 'a' },
        });
    });

    it('puts a large banner on the landing page and a wide one on the search pages, either when it is all there is', () => {
        const both = [auto('wide'), auto('large', { shape: 'large', image: { ...auto('large').image, width: 1200, height: 628 } })];
        expect(shown('landing', both)).toBe('large');
        expect(shown('hotel_search', both)).toBe('wide');
        expect(shown('flight_search', both)).toBe('wide');
        expect(shown('landing', [auto('wide')])).toBe('wide');
        expect(shown('flight_search', [auto('large', { shape: 'large' })])).toBe('large');
    });

    it('shows the newest of a shape', () => {
        expect(shown('hotel_search', [auto('old', { addedAt: 1 }), auto('new', { addedAt: 5 }), auto('mid', { addedAt: 3 })])).toBe('new');
    });

    it("shows a visitor only their own campaign's banners", () => {
        expect(shown('landing', [auto('mine')], GLOBAL)).toBeNull();
    });

    it('shows a banner only between its start and its end', () => {
        const day = 86_400_000;
        expect(shown('landing', [auto('later', { startsAt: NOW + day })])).toBeNull();
        expect(shown('landing', [auto('over', { endsAt: NOW - 1 })])).toBeNull();
        expect(shown('landing', [auto('now', { startsAt: NOW - day, endsAt: NOW + day })])).toBe('now');
        expect(shown('landing', [])).toBeNull();
    });

    it('never puts an ad size that is not landscape in a page slot', () => {
        const rect = auto('rect', { shape: 'other', image: { ...auto('rect').image, width: 300, height: 250 } });
        expect(shown('landing', [rect])).toBeNull();
        expect(shown('hotel_search', [rect])).toBeNull();
    });
});

describe('autoBannersOfSize', () => {
    const auto = (creativeId: string, width: number, height: number, extra: Partial<AutoBanner> = {}): AutoBanner => ({
        camref: MY.camref, creativeId, shape: 'other',
        href: `https://prf.hn/click/camref:${MY.camref}/creativeref:${creativeId}`,
        image: { src: `https://creative.prf.hn/source/camref:${MY.camref}/creativeref:${creativeId}`, width, height, alt: creativeId },
        startsAt: null, endsAt: null, addedAt: 0,
        ...extra,
    });

    it('gives every running banner of exactly that size, newest first, each with its creative id', () => {
        const banners = [
            auto('old', 300, 250, { addedAt: 1 }),
            auto('leader', 728, 90),
            auto('new', 300, 250, { addedAt: 9 }),
            auto('over', 300, 250, { endsAt: NOW - 1 }),
        ];
        expect(autoBannersOfSize('300x250', MY, banners, NOW)).toEqual([
            { href: banners[2].href, image: banners[2].image, creative: 'new' },
            { href: banners[0].href, image: banners[0].image, creative: 'old' },
        ]);
        expect(autoBannersOfSize('728x90', MY, banners, NOW).map(b => b.creative)).toEqual(['leader']);
        expect(autoBannersOfSize('300x600', MY, banners, NOW)).toEqual([]);
    });

    it("gives only the campaign's own", () => {
        expect(autoBannersOfSize('300x250', GLOBAL, [auto('mine', 300, 250)], NOW)).toEqual([]);
    });
});

describe('fetchPartnerizeBanners', () => {
    const fetchMock = vi.fn();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const PARTICIPATIONS = {
        data: [
            { campaign_id: '1011l7', status: 'a', camref: '1011lMy', campaign_info: { title: 'Traveloka MY' } },
            // the docs' own sample: keys with a stray colon, and the camref only inside the tracking link
            { 'campaign_id:': '1011l9', status: 'a', 'campaign_info:': { tracking_link: 'https://prf.hn/click/camref:1011lGl' } },
            { campaign_id: '1011l3', status: 'a', camref: '1011lOther' },
        ],
    };
    const routes = (creatives: Record<string, unknown>) => fetchMock.mockImplementation(async (input: string | URL) => {
        const url = new URL(String(input));
        if (url.pathname === '/v3/partner/1100l42/participations') return json(PARTICIPATIONS);
        const m = /^\/user\/publisher\/1100l42\/campaign\/([^/]+)\/creative$/.exec(url.pathname);
        if (m && m[1] in creatives) return json(creatives[m[1]]);
        return json({ error: 'not found' }, 404);
    });
    const paths = () => fetchMock.mock.calls.map(([u]) => { const url = new URL(String(u)); return url.pathname + url.search; });

    beforeEach(() => {
        cfg.PARTNERIZE_APPLICATION_KEY = 'app-key';
        cfg.PARTNERIZE_USER_API_KEY = 'user-key';
        cfg.PARTNERIZE_PUBLISHER_ID = '1100l42';
        fetchMock.mockReset();
        warn.mockReset();
        vi.stubGlobal('fetch', fetchMock);
    });
    afterEach(() => vi.unstubAllGlobals());

    it("finds each campaign by its camref and gathers its active banners, signed in with the account's keys", async () => {
        routes({
            '1011l7': { creatives: [{ creative: creative({ creative_id: 'my-1' }) }, { creative: creative({ creative_id: 'my-sq', width: 250, height: 250 }) }] },
            '1011l9': { creatives: [{ creative: creative({ creative_id: 'gl-1', width: 1200, height: 628 }) }] },
        });
        const out = await fetchPartnerizeBanners([MY, GLOBAL], NOW);

        expect(out?.banners.map(b => [b.camref, b.creativeId])).toEqual([['1011lMy', 'my-1'], ['1011lGl', 'gl-1']]);
        expect(out?.report).toEqual([
            { market: 'MY', camref: '1011lMy', campaignId: '1011l7', found: 2, kept: 1, skipped: [{ creativeId: 'my-sq', reason: 'neither landscape nor an ad size (250×250)' }] },
            { market: 'global', camref: '1011lGl', campaignId: '1011l9', found: 1, kept: 1, skipped: [] },
        ]);
        expect(paths()).toEqual([
            '/v3/partner/1100l42/participations?fields%5B%5D=camref',
            '/user/publisher/1100l42/campaign/1011l7/creative?status=y',
            '/user/publisher/1100l42/campaign/1011l9/creative?status=y',
        ]);
        for (const [, init] of fetchMock.mock.calls) {
            expect((init as RequestInit).headers).toMatchObject({
                Authorization: `Basic ${Buffer.from('app-key:user-key').toString('base64')}`,
            });
        }
    });

    it("pages through a campaign's banners while Partnerize says there are more", async () => {
        fetchMock.mockImplementation(async (input: string | URL) => {
            const url = new URL(String(input));
            if (url.pathname.endsWith('/participations')) return json(PARTICIPATIONS);
            const offset = Number(url.searchParams.get('offset') ?? 0);
            const page = offset === 0 ? ['p1', 'p2'] : offset === 2 ? ['p3'] : [];
            return json({ creatives: page.map(id => ({ creative: creative({ creative_id: id }) })), count: 3, offset, limit: 2 });
        });
        const out = await fetchPartnerizeBanners([MY], NOW);
        expect(out?.banners.map(b => b.creativeId)).toEqual(['p1', 'p2', 'p3']);
        expect(paths().slice(1)).toEqual([
            '/user/publisher/1100l42/campaign/1011l7/creative?status=y',
            '/user/publisher/1100l42/campaign/1011l7/creative?status=y&offset=2',
        ]);
    });

    it('reports a camref that is not one of the account’s campaigns, and asks nothing for it', async () => {
        routes({});
        const out = await fetchPartnerizeBanners([{ market: 'KR', camref: '1011lNope' }], NOW);
        expect(out).toEqual({ banners: [], report: [{ market: 'KR', camref: '1011lNope', campaignId: null, found: 0, kept: 0, skipped: [] }] });
        expect(paths()).toHaveLength(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('not among'), expect.objectContaining({ camref: '1011lNope' }));
    });

    it('fails as a whole when Partnerize refuses, answers in another shape, or cannot be reached', async () => {
        fetchMock.mockResolvedValueOnce(json({ error: { message: 'Unauthorized' } }, 401));
        expect(await fetchPartnerizeBanners([MY], NOW)).toBeNull();

        fetchMock.mockResolvedValueOnce(json({ unexpected: true }));
        expect(await fetchPartnerizeBanners([MY], NOW)).toBeNull();

        fetchMock.mockRejectedValueOnce(new Error('timeout'));
        expect(await fetchPartnerizeBanners([MY], NOW)).toBeNull();

        routes({});   // the campaign is found, but its banners are refused
        expect(await fetchPartnerizeBanners([MY], NOW)).toBeNull();
        expect(warn).toHaveBeenCalled();
    });

    it('asks nothing without the keys', async () => {
        cfg.PARTNERIZE_USER_API_KEY = undefined;
        expect(await fetchPartnerizeBanners([MY], NOW)).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
