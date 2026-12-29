import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    NODE_ENV: 'development' as string,
    GOLF_PARTNER: 'off' as 'off' | 'deemples' | 'mock',
    DEEMPLES_API_URL: undefined as string | undefined,
    DEEMPLES_SITE_URL: undefined as string | undefined,
    DEEMPLES_ORIGIN: undefined as string | undefined,
    DEEMPLES_PUBLIC_KEY: undefined as string | undefined,
    DEEMPLES_SECRET_KEY: undefined as string | undefined,
}));
vi.mock('@/config', () => ({ config: cfg }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));

import { golfPartner, resetGolfPartner } from '@/lib/golf/partner/provider';
import { DeemplesProvider } from '@/lib/golf/partner/deemples';
import { MockGolfPartner } from '@/lib/golf/partner/mock';

const LIVE = {
    GOLF_PARTNER: 'deemples' as const, DEEMPLES_API_URL: 'https://api.example', DEEMPLES_SITE_URL: 'https://site.example',
    DEEMPLES_ORIGIN: 'v2.cheapestgo.com', DEEMPLES_PUBLIC_KEY: 'public-1', DEEMPLES_SECRET_KEY: 'secret-1',
};

beforeEach(() => {
    Object.assign(cfg, {
        NODE_ENV: 'development', GOLF_PARTNER: 'off', DEEMPLES_API_URL: undefined, DEEMPLES_SITE_URL: undefined,
        DEEMPLES_ORIGIN: undefined, DEEMPLES_PUBLIC_KEY: undefined, DEEMPLES_SECRET_KEY: undefined,
    });
    vi.stubEnv('BRAND_NAME', 'CheapestGo');
    log.warn.mockReset();
    resetGolfPartner();
});
afterEach(() => vi.unstubAllEnvs());

describe('golfPartner', () => {
    it('is none when partner courses are off, the default', () => {
        expect(golfPartner()).toBeNull();
        expect(log.warn).not.toHaveBeenCalled();
    });

    it('is Deemples with every setting, the same one each time', () => {
        Object.assign(cfg, LIVE);
        const provider = golfPartner();
        expect(provider).toBeInstanceOf(DeemplesProvider);
        expect(provider).toMatchObject({ partner: 'deemples', mode: 'live' });
        expect(golfPartner()).toBe(provider);
    });

    it.each(['DEEMPLES_API_URL', 'DEEMPLES_SITE_URL', 'DEEMPLES_ORIGIN', 'DEEMPLES_PUBLIC_KEY', 'DEEMPLES_SECRET_KEY'])(
        'is none without %s, and says so once without saying any value', (missing) => {
            Object.assign(cfg, LIVE, { [missing]: undefined });
            expect(golfPartner()).toBeNull();
            expect(golfPartner()).toBeNull();
            expect(log.warn).toHaveBeenCalledTimes(1);
            expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/public-1|secret-1/);
        },
    );

    it('is none for an address that is not https', () => {
        Object.assign(cfg, LIVE, { DEEMPLES_API_URL: 'http://api.example' });
        expect(golfPartner()).toBeNull();
    });

    it.each(['AirangGo', 'GeomeeGo'])('is none on %s: partner courses are CheapestGo only (ADR-0007)', (brand) => {
        Object.assign(cfg, LIVE);
        vi.stubEnv('BRAND_NAME', brand);
        expect(golfPartner()).toBeNull();
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('ADR-0007'));
    });

    it('is the made-up one when asked for, with a site for its Book links', () => {
        Object.assign(cfg, { GOLF_PARTNER: 'mock', DEEMPLES_SITE_URL: 'https://site.example' });
        expect(golfPartner()).toBeInstanceOf(MockGolfPartner);
        expect(golfPartner()).toMatchObject({ partner: 'deemples', mode: 'mock', siteUrl: 'https://site.example' });
    });

    it('is none for the made-up one without a site, so its links never reach the real deemples.com', () => {
        cfg.GOLF_PARTNER = 'mock';
        expect(golfPartner()).toBeNull();
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('DEEMPLES_SITE_URL'));
    });

    it('never serves the made-up one on the live deployment', () => {
        vi.stubEnv('DEPLOY_ENV', 'production');
        Object.assign(cfg, { NODE_ENV: 'production', GOLF_PARTNER: 'mock', DEEMPLES_SITE_URL: 'https://site.example' });
        expect(golfPartner()).toBeNull();
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('live deployment'));
    });

    it('serves the made-up one on staging, which is a production build too, and warns', () => {
        vi.stubEnv('DEPLOY_ENV', 'staging');
        Object.assign(cfg, { NODE_ENV: 'production', GOLF_PARTNER: 'mock', DEEMPLES_SITE_URL: 'https://site.example' });
        expect(golfPartner()).toBeInstanceOf(MockGolfPartner);
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('made up'));
    });

    it('warns when the made-up one runs in production', () => {
        Object.assign(cfg, { NODE_ENV: 'production', GOLF_PARTNER: 'mock', DEEMPLES_SITE_URL: 'https://site.example' });
        golfPartner();
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('made up'));
    });
});

describe('the made-up partner', () => {
    const mock = new MockGolfPartner('https://site.example');
    const signal = new AbortController().signal;

    it('has four courses: two in Malaysia, one in Thailand, and an indoor venue with no city', async () => {
        const { courses } = await mock.courses(signal);
        expect(courses.map((c) => [c.name, c.country, c.venue])).toEqual(expect.arrayContaining([
            ['Palm Ridge Golf Club', 'Malaysia', 'course'],
            ['River Hills Country Club', 'Thailand', 'course'],
            ['Lotus Bay Golf Resort', 'Malaysia', 'course'],
            ['Swing Lab Indoor Golf', 'Malaysia', 'indoor'],
        ]));
        expect(courses.find((c) => c.venue === 'indoor')?.city).toBe('');
        expect(courses.every((c) => c.partner.bookUrl.startsWith('https://site.example/'))).toBe(true);
    });

    it('is closed on Mondays, and the same day always has the same tee times', async () => {
        expect((await mock.day('mock-palm-ridge', '2026-12-28', signal)).day.teeTimes).toEqual([]); // a Monday
        const tuesday = await mock.day('mock-palm-ridge', '2026-12-29', signal);
        expect(tuesday.day.teeTimes.length).toBeGreaterThan(3);
        expect(await mock.day('mock-palm-ridge', '2026-12-29', signal)).toEqual(tuesday);
        expect((await mock.openDays('mock-palm-ridge', '2026-12', signal)).map((d) => d.date)).not.toContain('2026-12-28');
    });

    it('has a course whose tee times always fail, so the error state can be seen', async () => {
        await expect(mock.day('mock-lotus-bay', '2026-12-29', signal)).rejects.toThrow('made to fail');
    });

    it("lists each open day at the day's dearest price per player, as Deemples often does", async () => {
        const [first] = await mock.openDays('mock-river-hills', '2026-12', signal);
        expect(first.price).toBe(4450);
    });

    it('lists a course from its cheapest price per player, as Deemples does', async () => {
        const { courses } = await mock.courses(signal);
        expect(courses.find((c) => c.name === 'River Hills Country Club')?.greenFeeFrom).toBe(4050);
    });
});
