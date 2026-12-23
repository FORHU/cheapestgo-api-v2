import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import type { GolfPartnerProvider } from '@/lib/golf/partner/types';

const cache = vi.hoisted(() => ({ store: new Map<string, unknown>(), get: vi.fn(), set: vi.fn() }));
vi.mock('@/lib/referrals/cache', () => ({ cacheGetJson: cache.get, cacheSetJson: cache.set, sha256: (s: string) => s }));
const partner = vi.hoisted(() => ({ current: null as GolfPartnerProvider | null }));
vi.mock('@/lib/golf/partner/provider', () => ({ golfPartner: () => partner.current }));
const budget = vi.hoisted(() => ({ take: vi.fn() }));
vi.mock('@/lib/golf/partner/budget', () => ({ CALLS_PER_MINUTE: 45, takeCall: budget.take }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));

import {
    BACK_OFF_MS, DAY_TTL_SECONDS, FRESH_MS, KEEP_SECONDS, LIST_KEY, OPEN_DAYS_TTL_SECONDS,
    forgetPartnerCopies, partnerCourseAt, partnerCourses, partnerDay, partnerOpenDays,
} from '@/services/golfPartner.service';
import { PartnerUnavailableError } from '@/lib/golf/partner/types';
import { partnerCourse, partnerTeeTime } from './golfPartner.fixtures';

/**
 * Asked as pages need it, kept so that pages rarely wait, one call for a question asked twice at
 * once, and never past the shared budget (spec §6.6–6.9).
 */

const SITE = 'https://site.example';
const NOW = new Date('2026-12-23T10:00:00Z');

type Fake = GolfPartnerProvider & {
    courses:  Mock<GolfPartnerProvider['courses']>;
    openDays: Mock<GolfPartnerProvider['openDays']>;
    day:      Mock<GolfPartnerProvider['day']>;
};

function provider(mode: 'live' | 'mock' = 'live'): Fake {
    return {
        partner: 'deemples',
        mode,
        siteUrl: SITE,
        courses:  vi.fn<GolfPartnerProvider['courses']>(async () => ({ courses: [partnerCourse()], dropped: [] })),
        openDays: vi.fn<GolfPartnerProvider['openDays']>(async () => [{ date: '2026-12-24', price: 230 }]),
        day:      vi.fn<GolfPartnerProvider['day']>(async () => ({ day: { currency: 'MYR', teeTimes: [partnerTeeTime()] }, dropped: [] })),
    };
}

const keptList = (fetchedAt: number, siteUrl = SITE) => ({ fetchedAt, siteUrl, courses: [partnerCourse({ name: 'Kept' })] });
const names = async () => (await partnerCourses()).map((c) => c.name);

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    cache.store.clear();
    cache.get.mockReset().mockImplementation(async (k: string) => cache.store.get(k) ?? null);
    cache.set.mockReset().mockImplementation(async (k: string, v: unknown) => { cache.store.set(k, v); });
    budget.take.mockReset().mockResolvedValue(true);
    log.info.mockReset();
    log.warn.mockReset();
    partner.current = provider();
    forgetPartnerCopies();
});
afterEach(() => vi.useRealTimers());

describe('the course list', () => {
    it('is none, and nobody is asked, without a partner', async () => {
        partner.current = null;
        expect(await partnerCourses()).toEqual([]);
        expect(cache.get).not.toHaveBeenCalled();
    });

    it('is asked for once, then kept in memory, and in Redis for a week', async () => {
        const p = provider();
        partner.current = p;
        expect(await partnerCourses()).toEqual([partnerCourse()]);
        expect(await partnerCourses()).toEqual([partnerCourse()]);
        expect(p.courses).toHaveBeenCalledTimes(1);
        expect(p.courses).toHaveBeenCalledWith(expect.any(AbortSignal));
        expect(cache.set).toHaveBeenCalledWith(LIST_KEY, { fetchedAt: NOW.getTime(), siteUrl: SITE, courses: [partnerCourse()] }, KEEP_SECONDS);
        expect(log.info).toHaveBeenCalledWith('[golf-partner] courses refreshed', expect.objectContaining({ kept: 1, dropped: 0 }));
    });

    it("starts from Redis's copy after a restart, without asking", async () => {
        const p = provider();
        partner.current = p;
        cache.store.set(LIST_KEY, keptList(NOW.getTime() - 60_000));
        expect(await names()).toEqual(['Kept']);
        expect(p.courses).not.toHaveBeenCalled();
    });

    it('answers a copy past its six hours at once, and refreshes it behind the answer', async () => {
        const p = provider();
        partner.current = p;
        cache.store.set(LIST_KEY, keptList(NOW.getTime() - FRESH_MS));
        expect(await names()).toEqual(['Kept']);
        await vi.waitFor(() => expect(cache.set).toHaveBeenCalled());
        expect(await names()).toEqual(['Palm Ridge Golf Club']);
        expect(p.courses).toHaveBeenCalledTimes(1);
    });

    it('does not use a copy made for another Deemples site', async () => {
        cache.store.set(LIST_KEY, keptList(NOW.getTime(), 'https://sandbox.example'));
        expect(await names()).toEqual(['Palm Ridge Golf Club']);
    });

    it('with no copy, answers none when the partner fails, and asks again only after a minute', async () => {
        const p = provider();
        p.courses.mockRejectedValue(new Error('Deemples /api/partners/v1/courses answered 502'));
        partner.current = p;
        expect(await partnerCourses()).toEqual([]);
        expect(log.warn).toHaveBeenCalledWith('[golf-partner] call failed', expect.objectContaining({ call: 'courses', err: expect.stringContaining('502') }));
        expect(await partnerCourses()).toEqual([]);
        expect(p.courses).toHaveBeenCalledTimes(1);
        vi.setSystemTime(NOW.getTime() + BACK_OFF_MS);
        await partnerCourses();
        expect(p.courses).toHaveBeenCalledTimes(2);
    });

    it('keeps answering a stale copy while the partner is down, asking again only after a minute', async () => {
        const p = provider();
        p.courses.mockRejectedValue(new Error('down'));
        partner.current = p;
        cache.store.set(LIST_KEY, keptList(NOW.getTime() - FRESH_MS));
        expect(await names()).toEqual(['Kept']);
        await vi.waitFor(() => expect(log.warn).toHaveBeenCalledWith('[golf-partner] call failed', expect.anything()));
        expect(await names()).toEqual(['Kept']);
        expect(p.courses).toHaveBeenCalledTimes(1);
    });

    it('is asked for once when asked twice at once', async () => {
        const p = provider();
        partner.current = p;
        await Promise.all([partnerCourses(), partnerCourses()]);
        expect(p.courses).toHaveBeenCalledTimes(1);
    });

    it('logs each course dropped, by name and reason', async () => {
        const p = provider();
        p.courses.mockResolvedValue({ courses: [], dropped: [{ id: 'c-9', name: 'Half Hour Club', reason: 'unreadable_time_zone', detail: '+5:30' }] });
        partner.current = p;
        await partnerCourses();
        expect(log.warn).toHaveBeenCalledWith('[golf-partner] dropped', { what: 'course', id: 'c-9', name: 'Half Hour Club', reason: 'unreadable_time_zone', detail: '+5:30' });
    });

    it('asks no one over the call budget', async () => {
        const p = provider();
        partner.current = p;
        budget.take.mockResolvedValue(false);
        expect(await partnerCourses()).toEqual([]);
        expect(p.courses).not.toHaveBeenCalled();
        expect(log.warn).toHaveBeenCalledWith('[golf-partner] over budget', expect.objectContaining({ call: 'courses' }));
    });

    it('keeps a made-up list in memory only, and spends no budget on it', async () => {
        partner.current = provider('mock');
        expect(await partnerCourses()).toHaveLength(1);
        expect(cache.get).not.toHaveBeenCalled();
        expect(cache.set).not.toHaveBeenCalled();
        expect(budget.take).not.toHaveBeenCalled();
    });
});

describe("a month's open days", () => {
    it('are asked for against a timeout, and kept 30 minutes', async () => {
        const p = provider();
        partner.current = p;
        expect(await partnerOpenDays('c-1', '2026-12')).toEqual([{ date: '2026-12-24', price: 230 }]);
        expect(p.openDays).toHaveBeenCalledWith('c-1', '2026-12', expect.any(AbortSignal));
        expect(cache.set).toHaveBeenCalledWith('golf:partner:deemples:dates:c-1:2026-12', [{ date: '2026-12-24', price: 230 }], OPEN_DAYS_TTL_SECONDS);
        await partnerOpenDays('c-1', '2026-12');
        expect(p.openDays).toHaveBeenCalledTimes(1);
    });

    it('are null when they cannot be had, so every day can be picked', async () => {
        const p = provider();
        p.openDays.mockRejectedValue(new Error('The operation was aborted due to timeout'));
        partner.current = p;
        expect(await partnerOpenDays('c-1', '2026-12')).toBeNull();
    });
});

describe("a day's tee times", () => {
    it('are kept 5 minutes before any price, and asked for once when asked twice at once', async () => {
        const p = provider();
        partner.current = p;
        const day = { currency: 'MYR', teeTimes: [partnerTeeTime()] };
        expect(await partnerDay('c-1', '2026-12-24')).toEqual(day);
        expect(cache.set).toHaveBeenCalledWith('golf:partner:deemples:day:c-1:2026-12-24', day, DAY_TTL_SECONDS);
        await Promise.all([partnerDay('c-1', '2026-12-25'), partnerDay('c-1', '2026-12-25')]);
        expect(p.day).toHaveBeenCalledTimes(2);
    });

    it('logs each tee time dropped', async () => {
        const p = provider();
        p.day.mockResolvedValue({ day: { currency: 'MYR', teeTimes: [] }, dropped: [{ id: '103', name: '08:50', reason: 'no_price' }] });
        partner.current = p;
        await partnerDay('c-1', '2026-12-24');
        expect(log.warn).toHaveBeenCalledWith('[golf-partner] dropped', { what: 'tee_time', courseId: 'c-1', date: '2026-12-24', id: '103', name: '08:50', reason: 'no_price' });
    });

    it('cannot be had when the partner fails, when over budget with nothing kept, or without a partner', async () => {
        const p = provider();
        p.day.mockRejectedValueOnce(new Error('Deemples answered 500'));
        partner.current = p;
        await expect(partnerDay('c-1', '2026-12-24')).rejects.toBeInstanceOf(PartnerUnavailableError);

        budget.take.mockResolvedValue(false);
        await expect(partnerDay('c-1', '2026-12-24')).rejects.toBeInstanceOf(PartnerUnavailableError);

        partner.current = null;
        await expect(partnerDay('c-1', '2026-12-24')).rejects.toBeInstanceOf(PartnerUnavailableError);
    });

    it('are answered from what is kept, even over the budget', async () => {
        cache.store.set('golf:partner:deemples:day:c-1:2026-12-24', { currency: 'MYR', teeTimes: [] });
        budget.take.mockResolvedValue(false);
        expect(await partnerDay('c-1', '2026-12-24')).toEqual({ currency: 'MYR', teeTimes: [] });
    });
});

describe('partnerCourseAt', () => {
    it('is the partner course at that page slug', async () => {
        expect(await partnerCourseAt('palm-ridge-golf-club', async () => [])).toEqual(partnerCourse());
        expect(await partnerCourseAt('nowhere', async () => [])).toBeNull();
    });

    it('is none when one of ours is that course, which is logged once', async () => {
        const ours = async () => [{ slug: 'palm-ridge', name: 'Palm Ridge Golf Club', country: 'Malaysia' }];
        expect(await partnerCourseAt('palm-ridge-golf-club', ours)).toBeNull();
        expect(await partnerCourseAt('palm-ridge-golf-club', ours)).toBeNull();
        expect(log.info.mock.calls.filter(([message]) => message === '[golf-partner] clash hidden')).toHaveLength(1);
    });
});
