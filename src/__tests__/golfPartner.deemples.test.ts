import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));

import { DeemplesProvider, PAUSE_MS, deemplesToken } from '@/lib/golf/partner/deemples';
import { deemplesCourse, deemplesTeeTime, oddPlayerSurcharge, partnerCourse } from './golfPartner.fixtures';

/**
 * Deemples' partner API, read only (spec §4, §6.3): every call signed for the UTC day, answers read
 * item by item, one 401 retried, refusals paused. Made-up keys and answers throughout.
 */

const SETTINGS = { apiUrl: 'https://api.example/', siteUrl: 'https://site.example', origin: 'v2.cheapestgo.com', publicKey: 'public-1', secretKey: 'secret-1' };
// HMAC-SHA256 under 'secret-1' of 'public-1-23-12-2026' and of 'public-1-24-12-2026', in hex.
const TOKEN_23 = 'da98eb49e3364e261c3dc0c85d9770b6836cacce68bc17125063e59624e82c1b';
const TOKEN_24 = 'b43cbc8cda1626d20ce4b2309877829cc20383365c146448f394c65860c52a36';

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), init);
const ok = (data: unknown) => json({ status: true, message: 'Success!', status_code: 200, data });
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const signal = new AbortController().signal;

let provider: DeemplesProvider;
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T10:00:00Z'));
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    provider = new DeemplesProvider(SETTINGS);
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('deemplesToken', () => {
    it("signs the public key and today's date in UTC, in hex", () => {
        expect(deemplesToken('public-1', 'secret-1', new Date('2026-12-23T00:00:00Z'))).toBe(TOKEN_23);
        expect(deemplesToken('public-1', 'secret-1', new Date('2026-12-24T00:00:00Z'))).toBe(TOKEN_24);
    });

    it('goes by the UTC date: 07:30 on 24 December in Manila is still the 23rd', () => {
        expect(deemplesToken('public-1', 'secret-1', new Date('2026-12-23T23:30:00Z'))).toBe(TOKEN_23);
    });
});

describe('asking Deemples', () => {
    it('signs each call and says where it comes from', async () => {
        fetchMock.mockResolvedValue(ok({ courses: [] }));
        await provider.courses(signal);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.example/api/partners/v1/courses');
        expect(init?.headers).toEqual({ accept: 'application/json', origin: 'v2.cheapestgo.com', 'access-token': TOKEN_23 });
        expect(init?.signal).toBe(signal);
    });

    it('reads every course it can, and says why it dropped the others', async () => {
        fetchMock.mockResolvedValue(ok({ courses: [
            deemplesCourse(),
            deemplesCourse({ id: 'c-2', name: 'No Currency', currency: null }),
            deemplesCourse({ id: 'c-3', name: 'Half Hour Club', course_time_zone: '+5:30' }),
        ] }));
        const out = await provider.courses(signal);
        expect(out.courses).toEqual([partnerCourse({ createdAt: '2026-12-23T10:00:00.000Z', updatedAt: '2026-12-23T10:00:00.000Z' })]);
        expect(out.dropped).toEqual([
            { id: 'c-2', name: 'No Currency', reason: 'unreadable', detail: 'currency' },
            { id: 'c-3', name: 'Half Hour Club', reason: 'unreadable_time_zone', detail: '+5:30' },
        ]);
    });

    it('keeps one of a course it lists twice, and says it dropped the repeat', async () => {
        fetchMock.mockResolvedValue(ok({ courses: [deemplesCourse(), deemplesCourse()] }));
        const out = await provider.courses(signal);
        expect(out.courses).toEqual([partnerCourse({ createdAt: '2026-12-23T10:00:00.000Z', updatedAt: '2026-12-23T10:00:00.000Z' })]);
        expect(out.dropped).toEqual([{ id: 'c-1', name: 'Palm Ridge Golf Club', reason: 'repeated' }]);
    });

    it("asks for a month's open days and keeps the readable ones", async () => {
        fetchMock.mockResolvedValue(ok({
            course: { course_id: 'c-1', course_name: 'Palm Ridge Golf Club' },
            available_dates: [
                { price: '230', currency: 'MYR', date: '2026-12-24', is_public_holiday: 0 },
                { price: '1,030', currency: 'MYR', date: '2026-12-26', is_public_holiday: 1 },
                { price: '230', currency: 'MYR', date: 'soon' },
            ],
        }));
        expect(await provider.openDays('c-1', '2026-12', signal)).toEqual([{ date: '2026-12-24', price: 230 }, { date: '2026-12-26', price: 1030 }]);
        expect(fetchMock.mock.calls[0][0]).toBe('https://api.example/api/partners/v1/courses/c-1/tee-times/available-dates?month=2026-12');
    });

    it("asks for a day's tee times, in time order, with the surcharge for their holes", async () => {
        fetchMock.mockResolvedValue(ok({
            course: { course_id: 'c-1', course_name: 'Palm Ridge Golf Club', currency: 'MYR' },
            tee_times: [
                deemplesTeeTime({ id: 102, time: '13:50:00' }),
                deemplesTeeTime({ id: 101, time: '08:50:00' }),
                deemplesTeeTime({ id: 103, prices: [] }),
            ],
            single_rider_surcharges: [oddPlayerSurcharge()],
        }));
        const out = await provider.day('c-1', '2026-12-24', signal);
        expect(fetchMock.mock.calls[0][0]).toBe('https://api.example/api/partners/v2/courses/c-1/tee-times?date=2026-12-24');
        expect(out.day.currency).toBe('MYR');
        expect(out.day.teeTimes.map((t) => [t.id, t.time, t.oddPlayerSurcharge])).toEqual([['101', '08:50', 100], ['102', '13:50', 100]]);
        expect(out.dropped).toEqual([{ id: '103', name: '08:50', reason: 'no_price' }]);
    });

    it('fails on an answer that says it failed', async () => {
        fetchMock.mockResolvedValue(json({ status: false, message: 'Request not found.', data: [] }));
        await expect(provider.courses(signal)).rejects.toThrow('Request not found.');
    });
});

describe('when Deemples refuses', () => {
    it('signs again and retries once after a 401: a token made just before UTC midnight', async () => {
        fetchMock.mockResolvedValueOnce(json({}, { status: 401 })).mockResolvedValueOnce(ok({ courses: [] }));
        await expect(provider.courses(signal)).resolves.toEqual({ courses: [], dropped: [] });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([[[401, 401]], [[403]], [[429]]])('stops asking for a minute after %j, and says so', async (statuses) => {
        log.warn.mockClear();
        for (const status of statuses) fetchMock.mockResolvedValueOnce(json({}, { status }));
        await expect(provider.courses(signal)).rejects.toThrow(`answered ${statuses[statuses.length - 1]}`);
        expect(provider.pausedUntilDate()).toEqual(new Date(Date.now() + PAUSE_MS));
        expect(log.warn).toHaveBeenCalledWith('[golf-partner] paused', expect.objectContaining({ status: statuses[statuses.length - 1] }));
        expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/secret-1|public-1|[0-9a-f]{64}/);

        fetchMock.mockClear();
        await expect(provider.courses(signal)).rejects.toThrow('not asking yet');
        expect(fetchMock).not.toHaveBeenCalled();

        vi.setSystemTime(Date.now() + PAUSE_MS);
        fetchMock.mockResolvedValue(ok({ courses: [] }));
        await expect(provider.courses(signal)).resolves.toEqual({ courses: [], dropped: [] });
    });

    it('does not pause for a server error', async () => {
        fetchMock.mockResolvedValueOnce(json({}, { status: 502 }));
        await expect(provider.courses(signal)).rejects.toThrow('answered 502');
        expect(provider.pausedUntilDate()).toBeNull();
    });
});
