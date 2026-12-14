import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const m = vi.hoisted(() => ({ fetch: vi.fn(), configured: vi.fn(), campaigns: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/recommendations/partnerizeBanners', () => ({
    fetchPartnerizeBanners: m.fetch,
    partnerizeConfigured: m.configured,
}));
vi.mock('@/lib/recommendations/travelokaMarkets', () => ({ travelokaCampaigns: m.campaigns }));

import {
    PARTNERIZE_REFRESH_MS, PARTNERIZE_RETRY_MS, partnerizeBanners, resetPartnerizeBanners,
} from '@/services/partnerizeBanners.service';

const MY = { market: 'MY', site: 'https://www.traveloka.com/en-my', camref: '1011lMy' };
const banner = (creativeId: string) => ({ camref: MY.camref, creativeId });
const START = Date.parse('2026-12-14T00:00:00Z');
const later = (ms: number) => vi.setSystemTime(START + ms);
/** Lets a fetch made behind a visitor's answer finish. */
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    resetPartnerizeBanners();
    m.configured.mockReset().mockReturnValue(true);
    m.campaigns.mockReset().mockReturnValue([MY]);
    m.fetch.mockReset().mockResolvedValue({ banners: [banner('a')], report: [] });
});
afterEach(() => vi.useRealTimers());

describe('partnerizeBanners', () => {
    it("asks Partnerize for every campaign's banners, then keeps them for the refresh period", async () => {
        expect(await partnerizeBanners()).toEqual([banner('a')]);
        expect(m.fetch).toHaveBeenCalledWith([MY], START);

        later(PARTNERIZE_REFRESH_MS - 1);
        await partnerizeBanners();
        expect(m.fetch).toHaveBeenCalledTimes(1);

        m.fetch.mockResolvedValue({ banners: [banner('b')], report: [] });
        later(PARTNERIZE_REFRESH_MS);
        expect(await partnerizeBanners()).toEqual([banner('a')]);
        expect(m.fetch).toHaveBeenCalledTimes(2);
        await settle();
        expect(await partnerizeBanners()).toEqual([banner('b')]);
        expect(m.fetch).toHaveBeenCalledTimes(2);
    });

    it('serves the banners it has while it fetches the next set', async () => {
        await partnerizeBanners();
        later(PARTNERIZE_REFRESH_MS);
        m.fetch.mockReturnValue(new Promise(() => {}));
        expect(await partnerizeBanners()).toEqual([banner('a')]);
        expect(await partnerizeBanners()).toEqual([banner('a')]);
        expect(m.fetch).toHaveBeenCalledTimes(2);
    });

    it('asks once for visitors who arrive together', async () => {
        const answers = await Promise.all([partnerizeBanners(), partnerizeBanners(), partnerizeBanners()]);
        expect(answers).toEqual([[banner('a')], [banner('a')], [banner('a')]]);
        expect(m.fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps the last banners it had when Partnerize fails, and asks again sooner', async () => {
        await partnerizeBanners();
        later(PARTNERIZE_REFRESH_MS);
        m.fetch.mockResolvedValue(null);
        expect(await partnerizeBanners()).toEqual([banner('a')]);
        await settle();
        expect(await partnerizeBanners()).toEqual([banner('a')]);

        later(PARTNERIZE_REFRESH_MS + PARTNERIZE_RETRY_MS - 1);
        await partnerizeBanners();
        expect(m.fetch).toHaveBeenCalledTimes(2);

        m.fetch.mockResolvedValue({ banners: [banner('c')], report: [] });
        later(PARTNERIZE_REFRESH_MS + PARTNERIZE_RETRY_MS);
        await partnerizeBanners();
        await settle();
        expect(await partnerizeBanners()).toEqual([banner('c')]);
    });

    it('counts a fetch that throws as a failure', async () => {
        m.fetch.mockRejectedValue(new Error('boom'));
        expect(await partnerizeBanners()).toEqual([]);
        later(PARTNERIZE_RETRY_MS - 1);
        await partnerizeBanners();
        expect(m.fetch).toHaveBeenCalledTimes(1);
    });

    it('gives none when the first ask fails, and does not ask again until the retry period is over', async () => {
        m.fetch.mockResolvedValue(null);
        expect(await partnerizeBanners()).toEqual([]);
        later(PARTNERIZE_RETRY_MS - 1);
        expect(await partnerizeBanners()).toEqual([]);
        expect(m.fetch).toHaveBeenCalledTimes(1);
    });

    it('asks nothing without the Partnerize keys, or without a Traveloka campaign', async () => {
        m.configured.mockReturnValue(false);
        expect(await partnerizeBanners()).toEqual([]);
        m.configured.mockReturnValue(true);
        m.campaigns.mockReturnValue([]);
        expect(await partnerizeBanners()).toEqual([]);
        expect(m.fetch).not.toHaveBeenCalled();
    });
});
