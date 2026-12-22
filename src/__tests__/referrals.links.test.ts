import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * A "Book on Aviasales" click counts on the Travelpayouts dashboard only through a link the Links
 * API made. The referral offers first shipped with `marker=` alone, and the clicks stopped showing;
 * these hold the conversion in place, and its fallback for when it cannot be had.
 */

const cfg = vi.hoisted(() => ({
    REFERRAL_PROVIDER: 'aviasales' as 'aviasales' | 'mock',
    TRAVELPAYOUTS_API_TOKEN: 'tp-token' as string | undefined,
    TRAVELPAYOUTS_MARKER: '123456' as string | undefined,
    TRAVELPAYOUTS_TRS: '987654' as string | undefined,
}));
vi.mock('@/config', () => ({ config: cfg }));
const store = vi.hoisted(() => new Map<string, string>());
vi.mock('@/lib/redis', () => ({
    redis: {
        get: async (key: string) => store.get(key) ?? null,
        setex: async (key: string, _ttl: number, value: string) => { store.set(key, value); },
    },
}));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));

import {
    FLIGHT_SEARCH_SUB_ID, LINKS_ENDPOINT, ReferralLinkRequest, referralLink, referralSubId, resetReferralLinkWarnings,
} from '@/lib/referrals/links';

const FARE = 'https://www.aviasales.com/search/MNL1201ICN1?t=UO1799_abc&search_date=13122026';
const TRACKED = 'https://aviasales.tpo.li/kYdrdOoe';

const linksAnswer = (link: Record<string, unknown>) => ({
    ok: true, status: 200, json: async () => ({ code: 'success', status: 200, result: { trs: 987654, marker: 123456, shorten: true, links: [link] } }),
});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
    Object.assign(cfg, { REFERRAL_PROVIDER: 'aviasales', TRAVELPAYOUTS_API_TOKEN: 'tp-token', TRAVELPAYOUTS_MARKER: '123456', TRAVELPAYOUTS_TRS: '987654' });
    store.clear();
    log.warn.mockReset();
    resetReferralLinkWarnings();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('referralLink', () => {
    it("asks the Links API for Travelpayouts' own link, under our project, Partner ID and sub id", async () => {
        fetchMock.mockResolvedValue(linksAnswer({ url: FARE, code: 'success', partner_url: TRACKED }));

        // The page sends the offer's link, which already carries a marker: the Links API sets its own.
        expect(await referralLink(`${FARE}&marker=123456`)).toEqual({ url: TRACKED, tracked: true });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [endpoint, init] = fetchMock.mock.calls[0];
        expect(endpoint).toBe(LINKS_ENDPOINT);
        expect(init.headers['X-Access-Token']).toBe('tp-token');
        expect(JSON.parse(init.body)).toEqual({
            trs: 987654,
            marker: 123456,
            shorten: true,
            links: [{ url: FARE, sub_id: FLIGHT_SEARCH_SUB_ID }],
        });
    });

    it('keeps a converted link, so the same fare clicked again asks nothing', async () => {
        fetchMock.mockResolvedValue(linksAnswer({ url: FARE, code: 'success', partner_url: TRACKED }));
        await referralLink(FARE);
        expect(await referralLink(`${FARE}&marker=123456`)).toEqual({ url: TRACKED, tracked: true });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['refuses the link', linksAnswer({ url: FARE, code: 'error', partner_url: null, message: 'the partner program is not connected' })],
        ['answers something else', linksAnswer({ url: FARE, code: 'success', partner_url: 'javascript:alert(1)' })],
        ['is not OK', { ok: false, status: 401, json: async () => ({}) }],
        ['answers in another shape', { ok: true, status: 200, json: async () => ({ links: [] }) }],
    ])('goes on the fare link with our Partner ID when the Links API %s', async (_, answer) => {
        fetchMock.mockResolvedValue(answer);
        // A marker someone else put on the link is replaced with ours.
        const link = await referralLink(`${FARE}&marker=999`);
        expect(link.tracked).toBe(false);
        expect(new URL(link.url).searchParams.get('marker')).toBe('123456');
        expect(new URL(link.url).pathname).toBe('/search/MNL1201ICN1');
        expect(log.warn).toHaveBeenCalled();
        expect(store.size).toBe(0);
    });

    it('goes on the fare link when the Links API fails or is slow', async () => {
        fetchMock.mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
        const link = await referralLink(FARE);
        expect(link).toEqual({ url: `${FARE}&marker=123456`, tracked: false });
        expect(log.warn).toHaveBeenCalledWith('[referrals] links API failed', { partner: 'aviasales', err: expect.stringContaining('TimeoutError') });
    });

    it('asks nothing without the project ID, and says so once', async () => {
        cfg.TRAVELPAYOUTS_TRS = undefined;
        expect(await referralLink(FARE)).toEqual({ url: `${FARE}&marker=123456`, tracked: false });
        await referralLink(FARE);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(log.warn).toHaveBeenCalledTimes(1);
        expect(log.warn.mock.calls[0][0]).toContain('TRAVELPAYOUTS_TRS');
    });

    it('asks nothing for the made-up offers', async () => {
        cfg.REFERRAL_PROVIDER = 'mock';
        expect((await referralLink(FARE)).tracked).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('ReferralLinkRequest', () => {
    it('takes an Aviasales search link, on either of its hosts', () => {
        expect(ReferralLinkRequest.parse({ url: FARE })).toEqual({ partner: 'aviasales', url: FARE });
        expect(ReferralLinkRequest.safeParse({ url: 'https://aviasales.com/search/MNL1201ICN1' }).success).toBe(true);
    });

    it.each([
        ['plain http', 'http://www.aviasales.com/search/MNL1201ICN1'],
        ['another host', 'https://evil.example/search/MNL1201ICN1'],
        ['a host that only ends like it', 'https://notaviasales.com/search/MNL1201ICN1'],
        ['a host that only starts like it', 'https://www.aviasales.com.evil.example/search/MNL1201ICN1'],
        ['a login in the address', 'https://www.aviasales.com@evil.example/search/MNL1201ICN1'],
        ['another page of the partner\'s', 'https://www.aviasales.com/account'],
        ['not a URL', 'aviasales.com/search/MNL1201ICN1'],
    ])('refuses %s', (_, url) => {
        expect(ReferralLinkRequest.safeParse({ url }).success).toBe(false);
    });

    it('refuses another partner', () => {
        expect(ReferralLinkRequest.safeParse({ partner: 'traveloka', url: FARE }).success).toBe(false);
    });
});

const KLOOK = 'https://www.klook.com/hotels/searchresult/?city_id=13&stype=city&svalue=13&check_in=2027-01-12&check_out=2027-01-15&room_num=1&adult_num=2&child_num=0';
const KLOOK_TRACKED = 'https://klook.tpo.li/AbCdEf12';

describe('referralLink for Klook', () => {
    it.each([
        ['map_menu', 'hotel_map_klook'],
        ['list_section', 'hotel_list_klook'],
        [undefined, 'hotel_klook'],
    ] as const)('converts a link clicked in %s under the sub id %s', async (placement, subId) => {
        fetchMock.mockResolvedValue(linksAnswer({ url: KLOOK, code: 'success', partner_url: KLOOK_TRACKED }));

        expect(await referralLink(KLOOK, { partner: 'klook', placement })).toEqual({ url: KLOOK_TRACKED, tracked: true });

        const [, init] = fetchMock.mock.calls[0];
        expect(JSON.parse(init.body).links).toEqual([{ url: KLOOK, sub_id: subId }]);
    });

    it("keeps each placement's link apart", async () => {
        fetchMock
            .mockResolvedValueOnce(linksAnswer({ url: KLOOK, code: 'success', partner_url: 'https://klook.tpo.li/map' }))
            .mockResolvedValueOnce(linksAnswer({ url: KLOOK, code: 'success', partner_url: 'https://klook.tpo.li/list' }));

        expect((await referralLink(KLOOK, { partner: 'klook', placement: 'map_menu' })).url).toBe('https://klook.tpo.li/map');
        expect((await referralLink(KLOOK, { partner: 'klook', placement: 'list_section' })).url).toBe('https://klook.tpo.li/list');
        expect((await referralLink(KLOOK, { partner: 'klook', placement: 'map_menu' })).url).toBe('https://klook.tpo.li/map');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('goes on the plain Klook link, with no marker, when the Links API cannot convert it', async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });

        expect(await referralLink(KLOOK, { partner: 'klook', placement: 'map_menu' })).toEqual({ url: KLOOK, tracked: false });
        expect(log.warn).toHaveBeenCalledWith('[referrals] links API refused', { partner: 'klook', status: 401 });
    });

    it('asks nothing for Klook when running on made-up offers', async () => {
        cfg.REFERRAL_PROVIDER = 'mock';
        expect(await referralLink(KLOOK, { partner: 'klook' })).toEqual({ url: KLOOK, tracked: false });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('referralSubId', () => {
    it("keeps Aviasales' sub id wherever it is clicked", () => {
        expect(referralSubId('aviasales')).toBe(FLIGHT_SEARCH_SUB_ID);
        expect(referralSubId('aviasales', 'map_menu')).toBe(FLIGHT_SEARCH_SUB_ID);
    });
});

describe('ReferralLinkRequest for Klook', () => {
    it.each([
        ['its hotel search', KLOOK],
        ['its site search', 'https://www.klook.com/search/result/?query=Seoul'],
        ["a city's transport page", 'https://www.klook.com/destination/c13-seoul/4-transport/'],
        ['its airport transfers', 'https://www.klook.com/airport-transfers/'],
        ['its hotel home page', 'https://www.klook.com/hotels/'],
        ['its home page', 'https://www.klook.com/'],
        ['its bare host', 'https://klook.com/hotels/'],
    ])('takes %s', (_, url) => {
        expect(ReferralLinkRequest.safeParse({ partner: 'klook', url, placement: 'map_menu' }).success).toBe(true);
    });

    it.each([
        ['plain http', 'http://www.klook.com/hotels/'],
        ['another host', 'https://evil.example/hotels/'],
        ['a host that only starts like it', 'https://www.klook.com.evil.example/hotels/'],
        ['a login in the address', 'https://www.klook.com@evil.example/hotels/'],
        ["another page of the partner's", 'https://www.klook.com/account/'],
        ['an Aviasales link', FARE],
    ])('refuses %s', (_, url) => {
        expect(ReferralLinkRequest.safeParse({ partner: 'klook', url }).success).toBe(false);
    });

    it("refuses a Klook link sent as Aviasales'", () => {
        expect(ReferralLinkRequest.safeParse({ url: KLOOK }).success).toBe(false);
    });

    it('refuses a placement it does not know', () => {
        expect(ReferralLinkRequest.safeParse({ partner: 'klook', url: KLOOK, placement: 'footer' }).success).toBe(false);
    });

    it('carries the placement through', () => {
        expect(ReferralLinkRequest.parse({ partner: 'klook', url: KLOOK, placement: 'list_section' }))
            .toEqual({ partner: 'klook', url: KLOOK, placement: 'list_section' });
    });
});
