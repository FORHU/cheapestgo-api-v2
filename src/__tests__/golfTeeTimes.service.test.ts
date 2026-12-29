import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/prisma', () => ({ prisma: {} }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));
// The partner is handed to the service below; this keeps the real one, and the Redis and settings it
// loads, out of these tests (golfPartner.service.test.ts tests it).
vi.mock('@/services/golfPartner.service', () => ({ partnerCourseAt: vi.fn(async () => null), partnerOpenDays: vi.fn(async () => null), partnerDay: vi.fn() }));

import { GolfTeeTimesService } from '@/services/golfTeeTimes.service';
import type { GolfCourse } from '@/repositories/golf.repository';
import type { GenerationSource, NewTeeTime, DayTeeTime, ScheduleDeleteFacts, TeeTimeSchedule } from '@/repositories/golfTeeTimes.repository';
import type { ScheduleInput } from '@/lib/golf/scheduleInput';
import type { RatesResult } from '@/services/exchange-rates.service';
import { AppError } from '@/middleware/error.middleware';
import { PartnerUnavailableError, type PartnerCourse, type PartnerDay, type PartnerOpenDay } from '@/lib/golf/partner/types';
import { partnerCourse, partnerTeeTime } from './golfPartner.fixtures';

/**
 * Tee times: made from a course's schedules on its own clock, listed only past the lead time and
 * inside the course's window, and priced all-in per player in the visitor's currency.
 */

const COURSE = '0b6c7a2e-1111-4a5b-9c3d-000000000001';
const SCHED = '0b6c7a2e-2222-4a5b-9c3d-000000000002';
const NOW = new Date('2026-11-04T03:00:00Z'); // 11:00 on 4 Nov in Manila

const course = (over: Partial<GolfCourse> = {}): GolfCourse => ({
    id: COURSE, slug: 'wack-wack', name: 'Wack Wack', country: 'Philippines', city: 'Mandaluyong', address: null,
    description: '', holes: 18, par: 72, greenFeeFrom: 85, currency: 'USD', imageUrls: [], amenities: [],
    status: 'published', createdAt: '', updatedAt: '', timezone: 'Asia/Manila', bookingWindowDays: 60, freeCancelHours: 48,
    scheduleCount: 1, bookable: true, ...over,
});

const schedule = (over: Partial<TeeTimeSchedule> = {}): TeeTimeSchedule => ({
    id: 's1', courseId: COURSE, name: 'Sunday mornings', daysOfWeek: [0], firstTee: '07:00', lastTee: '07:20',
    intervalMinutes: 10, spots: 4, pricePerPlayer: 85, createdAt: '', ...over,
});

const RATES: RatesResult = { rates: { USD: 1, KRW: 0.00075 }, source: 'live', provider: 'test', fetchedAt: NOW.getTime(), missing: [] };

function fakes() {
    const teeTimes = {
        listSchedules:     vi.fn(async (_c: string) => [] as TeeTimeSchedule[]),
        createSchedule:    vi.fn(async (_c: string, s: ScheduleInput) => schedule({ name: s.name })),
        deleteSchedule:    vi.fn(async (_c: string, _s: string, _allow: (f: ScheduleDeleteFacts) => boolean) => 'deleted' as 'deleted' | 'missing' | 'refused'),
        generationSources: vi.fn(async (_c?: string) => [] as GenerationSource[]),
        insertTeeTimes:    vi.fn(async (rows: NewTeeTime[]) => rows.length),
        listDayTeeTimes:  vi.fn(async (_c: string, _f: Date, _t: Date) => [] as DayTeeTime[]),
        openTeeTimeDates:  vi.fn(async (_c: string, _f: Date, _t: Date, _tz: string) => [] as string[]),
    };
    const courses = {
        findById:   vi.fn(async (_id: string) => course() as GolfCourse | null),
        findBySlug: vi.fn(async (_slug: string) => course() as GolfCourse | null),
    };
    const partner = {
        course:   vi.fn(async (_slug: string) => null as PartnerCourse | null),
        openDays: vi.fn(async (_courseId: string, _month: string) => null as PartnerOpenDay[] | null),
        day:      vi.fn(async (_courseId: string, _date: string): Promise<PartnerDay> => ({ currency: 'MYR', teeTimes: [] })),
    };
    return { teeTimes, courses, partner };
}

let f: ReturnType<typeof fakes>;
let rates: ReturnType<typeof vi.fn<() => Promise<RatesResult | null>>>;
let svc: GolfTeeTimesService;

beforeEach(() => {
    f = fakes();
    rates = vi.fn<() => Promise<RatesResult | null>>(async () => RATES);
    log.warn.mockReset();
    svc = new GolfTeeTimesService(f.teeTimes, f.courses, rates, f.partner);
});

const input: ScheduleInput = { name: 'Sunday mornings', daysOfWeek: [0], firstTee: '07:00', lastTee: '07:20', intervalMinutes: 10, spots: 4, pricePerPlayer: 85 };

describe('adding a schedule', () => {
    it("needs the course's time zone first", async () => {
        f.courses.findById.mockResolvedValueOnce(course({ timezone: null }));
        const err = await svc.addSchedule(COURSE, input).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AppError);
        expect(err).toMatchObject({ statusCode: 409, code: 'NO_TIMEZONE' });
        expect(f.teeTimes.createSchedule).not.toHaveBeenCalled();
    });

    it("makes that course's tee times straight away and says how many", async () => {
        f.teeTimes.generationSources.mockResolvedValueOnce([{ ...schedule(), timezone: 'Asia/Manila', currency: 'USD', windowDays: 14 }]);
        const out = await svc.addSchedule(COURSE, input, NOW);
        expect(out?.schedule.name).toBe('Sunday mornings');
        expect(f.teeTimes.generationSources).toHaveBeenCalledWith(COURSE);
        // Two Sundays in a 14-day window from 4 Nov (8th and 15th), three tee times each.
        expect(out?.created).toBe(6);
    });

    it('answers null for a course that is not there', async () => {
        f.courses.findById.mockResolvedValueOnce(null);
        expect(await svc.addSchedule(COURSE, input)).toBeNull();
    });
});

describe('deleting a schedule', () => {
    const ruleUsed = async () => {
        await svc.removeSchedule(COURSE, SCHED);
        return f.teeTimes.deleteSchedule.mock.calls[0][2];
    };

    it("keeps a published course's last schedule", async () => {
        const allow = await ruleUsed();
        expect(allow({ status: 'published', scheduleCount: 1 })).toBe(false);
        expect(allow({ status: 'published', scheduleCount: 2 })).toBe(true);
        expect(allow({ status: 'draft', scheduleCount: 1 })).toBe(true);
    });

    it('says so when the rule refuses', async () => {
        f.teeTimes.deleteSchedule.mockResolvedValueOnce('refused');
        const err = await svc.removeSchedule(COURSE, SCHED).catch((e: unknown) => e);
        expect(err).toMatchObject({ statusCode: 409, code: 'LAST_SCHEDULE' });
    });

    it('answers false for a schedule that is not there', async () => {
        f.teeTimes.deleteSchedule.mockResolvedValueOnce('missing');
        expect(await svc.removeSchedule(COURSE, SCHED)).toBe(false);
    });
});

describe('generation', () => {
    it("makes each schedule's tee times on its course's clock, from now to the end of the window", async () => {
        f.teeTimes.generationSources.mockResolvedValueOnce([{ ...schedule(), timezone: 'Asia/Manila', currency: 'USD', windowDays: 7 }]);
        await svc.generate({ now: NOW });
        const rows = f.teeTimes.insertTeeTimes.mock.calls[0][0];
        expect(rows.map((r) => r.startsAt.toISOString())).toEqual([
            '2026-11-07T23:00:00.000Z', '2026-11-07T23:10:00.000Z', '2026-11-07T23:20:00.000Z', // Sun 8 Nov, Manila
        ]);
        expect(rows[0]).toMatchObject({ courseId: COURSE, scheduleId: 's1', spots: 4, pricePerPlayer: 85, currency: 'USD' });
    });

    it('carries on past a course that fails', async () => {
        const other = '0b6c7a2e-3333-4a5b-9c3d-000000000003';
        f.teeTimes.generationSources.mockResolvedValueOnce([
            { ...schedule(), timezone: 'Asia/Manila', currency: 'USD', windowDays: 7 },
            { ...schedule({ id: 's2', courseId: other }), timezone: 'Asia/Manila', currency: 'USD', windowDays: 7 },
        ]);
        f.teeTimes.insertTeeTimes.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(3);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        expect(await svc.generate({ now: NOW })).toBe(3);
    });
});

describe('availability', () => {
    const teeTime = (over: Partial<DayTeeTime> = {}): DayTeeTime => ({
        id: 't1', startsAt: new Date('2026-11-14T23:30:00Z'), spots: 4, spotsLeft: 3, pricePerPlayer: 85, currency: 'USD', status: 'open', ...over,
    });

    it('is not offered for a course that is not published and bookable', async () => {
        f.courses.findBySlug.mockResolvedValueOnce(course({ status: 'draft' }));
        expect(await svc.availability('wack-wack', { players: 2 }, NOW)).toBeNull();
        f.courses.findBySlug.mockResolvedValueOnce(course({ bookable: false }));
        expect(await svc.availability('wack-wack', { players: 2 }, NOW)).toBeNull();
    });

    it('reads the asked day on the course clock', async () => {
        const out = await svc.availability('wack-wack', { date: '2026-11-05', players: 2 }, NOW);
        expect(out).toMatchObject({ timezone: 'Asia/Manila', date: '2026-11-05', firstDate: '2026-11-05', lastDate: '2027-01-02', players: 2 });
        const [, from, to] = f.teeTimes.listDayTeeTimes.mock.calls[0];
        expect(from.toISOString()).toBe('2026-11-04T16:00:00.000Z'); // midnight Manila, 5 Nov
        expect(to.toISOString()).toBe('2026-11-05T16:00:00.000Z');   // midnight Manila, 6 Nov
    });

    it('never lists a tee time inside the lead time', async () => {
        f.teeTimes.listDayTeeTimes.mockResolvedValueOnce([
            teeTime({ id: 'soon', startsAt: new Date(NOW.getTime() + 3_600_000) }),
            teeTime({ id: 'later', startsAt: new Date(NOW.getTime() + 30 * 3_600_000) }),
        ]);
        const out = await svc.availability('wack-wack', { date: '2026-11-05', players: 1 }, NOW);
        expect(out!.teeTimes.map((t) => t.id)).toEqual(['later']);
    });

    describe('spacing by party', () => {
        // A tee time every 30 minutes from 06:30 to 12:30, Manila.
        const day = Array.from({ length: 13 }, (_, i) => teeTime({
            id: `t${i}`, startsAt: new Date(Date.parse('2026-11-14T22:30:00Z') + i * 1_800_000),
        }));
        const times = async (players: number, c = course()) => {
            f.courses.findBySlug.mockResolvedValueOnce(c);
            f.teeTimes.listDayTeeTimes.mockResolvedValueOnce(day);
            const out = await svc.availability('wack-wack', { date: '2026-11-15', players }, NOW);
            return out!.teeTimes.map((t) => t.localTime);
        };

        it.each([
            [1, ['06:30', '09:00', '11:30']],
            [2, ['06:30', '09:30', '12:30']],
            [3, ['06:30', '10:00']],
            [4, ['06:30', '10:30']],
        ])('offers a party of %i tee times a round apart', async (players, expected) => {
            expect(await times(players)).toEqual(expected);
        });

        it('takes half as long on nine holes', async () => {
            expect(await times(4, course({ holes: 9 }))).toEqual(['06:30', '08:30', '10:30', '12:30']);
        });

        it('takes no longer past 18 holes', async () => {
            expect(await times(4, course({ holes: 36 }))).toEqual(['06:30', '10:30']);
        });

        it('leaves the others where they are when one is full, so times do not shift as people book', async () => {
            f.courses.findBySlug.mockResolvedValueOnce(course());
            f.teeTimes.listDayTeeTimes.mockResolvedValueOnce(day.map((t) => (t.id === 't5' ? { ...t, spotsLeft: 0 } : t)));
            const out = await svc.availability('wack-wack', { date: '2026-11-15', players: 1 }, NOW);
            expect(out!.teeTimes.map((t) => t.localTime)).toEqual(['06:30', '11:30']);
        });

        it('keeps a closed tee time in the spacing, and off the list', async () => {
            f.courses.findBySlug.mockResolvedValueOnce(course());
            f.teeTimes.listDayTeeTimes.mockResolvedValueOnce(day.map((t) => (t.id === 't5' ? { ...t, status: 'closed' as const } : t)));
            const out = await svc.availability('wack-wack', { date: '2026-11-15', players: 1 }, NOW);
            expect(out!.teeTimes.map((t) => t.localTime)).toEqual(['06:30', '11:30']);
        });
    });

    it('answers a date outside the range for the nearest end', async () => {
        expect((await svc.availability('wack-wack', { date: '2030-01-01', players: 2 }, NOW))?.date).toBe('2027-01-02');
        expect((await svc.availability('wack-wack', { date: '2026-11-01', players: 2 }, NOW))?.date).toBe('2026-11-05');
    });

    it('with no date asked, answers the first date that has an open tee time, and says which days have them', async () => {
        // Tomorrow's morning tee times fall inside the lead time, so the first one listable is on the 6th.
        f.teeTimes.openTeeTimeDates.mockResolvedValueOnce(['2026-11-06', '2026-11-09']);
        const out = await svc.availability('wack-wack', { players: 2 }, NOW);
        expect(out).toMatchObject({ date: '2026-11-06', openDates: ['2026-11-06', '2026-11-09'] });
        const [, from, , tz] = f.teeTimes.openTeeTimeDates.mock.calls[0];
        expect(from.toISOString()).toBe('2026-11-05T03:00:00.000Z');
        expect(tz).toBe('Asia/Manila');
    });

    it('with no date asked and no tee times at all, answers the first date in range', async () => {
        expect((await svc.availability('wack-wack', { players: 2 }, NOW))?.date).toBe('2026-11-05');
    });

    it('tops up a course whose tee times ran out, once, and lists what that made', async () => {
        f.teeTimes.generationSources.mockResolvedValueOnce([{ ...schedule(), timezone: 'Asia/Manila', currency: 'USD', windowDays: 14 }]);
        f.teeTimes.openTeeTimeDates.mockResolvedValueOnce([]).mockResolvedValueOnce(['2026-11-07']);
        const out = await svc.availability('wack-wack', { players: 2 }, NOW);
        expect(f.teeTimes.generationSources).toHaveBeenCalledWith(COURSE);
        expect(f.teeTimes.insertTeeTimes).toHaveBeenCalled();
        expect(out).toMatchObject({ date: '2026-11-07', openDates: ['2026-11-07'] });
    });

    it('does not try to top up a course that has open tee times, or no schedules', async () => {
        f.teeTimes.openTeeTimeDates.mockResolvedValueOnce(['2026-11-06']);
        await svc.availability('wack-wack', { players: 2 }, NOW);
        f.courses.findBySlug.mockResolvedValueOnce(course({ scheduleCount: 0 }));
        await svc.availability('wack-wack', { players: 2 }, NOW);
        expect(f.teeTimes.generationSources).not.toHaveBeenCalled();
    });

    it("prices each tee time all-in per player in the visitor's currency", async () => {
        f.teeTimes.listDayTeeTimes.mockResolvedValueOnce([teeTime()]);
        const out = await svc.availability('wack-wack', { date: '2026-11-15', players: 2, currency: 'KRW' }, NOW);
        const [t] = out!.teeTimes;
        expect(t).toMatchObject({ id: 't1', localTime: '07:30', spotsLeft: 3, currency: 'KRW' });
        expect(Number.isInteger(t.allInPerPlayer)).toBe(true);
        expect(t.allInPerPlayer!).toBeGreaterThan(113333); // more than the green fee alone, 85 USD in won
    });

    it('leaves a tee time unpriced only when its price cannot be converted', async () => {
        f.teeTimes.listDayTeeTimes.mockResolvedValueOnce([teeTime()]);
        const out = await svc.availability('wack-wack', { date: '2026-11-15', players: 2, currency: 'THB' }, NOW);
        expect(out!.teeTimes[0]).toMatchObject({ allInPerPlayer: null, currency: null });
    });

    it("prices in the course's currency when the visitor has not said", async () => {
        f.teeTimes.listDayTeeTimes.mockResolvedValueOnce([teeTime()]);
        const out = await svc.availability('wack-wack', { date: '2026-11-15', players: 2 }, NOW);
        expect(out!.teeTimes[0].currency).toBe('USD');
    });

    it('has no partner details for our own courses, and asks no partner', async () => {
        f.teeTimes.listDayTeeTimes.mockResolvedValueOnce([teeTime()]);
        const out = await svc.availability('wack-wack', { date: '2026-11-15', players: 2 }, NOW);
        expect(out!.teeTimes[0].partner).toBeNull();
        expect(f.partner.course).not.toHaveBeenCalled();
    });
});

describe('a partner course', () => {
    const AT = new Date('2026-12-23T10:00:00Z'); // 18:00 on 23 Dec in Kuala Lumpur
    const ask = (q: { date?: string; players?: number; currency?: string } = {}) =>
        svc.availability('palm-ridge-golf-club', { players: 2, ...q }, AT);

    beforeEach(() => {
        f.courses.findBySlug.mockResolvedValue(null);
        f.partner.course.mockResolvedValue(partnerCourse());
        f.partner.openDays.mockImplementation(async (_id, month) => (month === '2026-12'
            ? [{ date: '2026-12-23', price: 230 }, { date: '2026-12-24', price: 230 }, { date: '2026-12-26', price: 230 }]
            : []));
        f.partner.day.mockResolvedValue({ currency: 'MYR', teeTimes: [partnerTeeTime({ id: '102', time: '13:50' }), partnerTeeTime({ id: '101', time: '08:50' })] });
    });

    it('asks for the open days of each month its 60 days touch', async () => {
        await ask();
        expect(f.partner.openDays.mock.calls.map(([id, month]) => [id, month])).toEqual([['c-1', '2026-12'], ['c-1', '2027-01'], ['c-1', '2027-02']]);
    });

    it('answers its open days, from the first to the last, starting on the first', async () => {
        expect(await ask()).toMatchObject({
            timezone: 'Etc/GMT-8', date: '2026-12-23', firstDate: '2026-12-23', lastDate: '2026-12-26', players: 2,
            openDates: ['2026-12-23', '2026-12-24', '2026-12-26'],
        });
        expect(f.partner.day).toHaveBeenCalledWith('c-1', '2026-12-23');
    });

    it('lists tee times in time order, without those starting in under two hours', async () => {
        expect((await ask({ date: '2026-12-24' }))!.teeTimes.map((t) => [t.id, t.localTime, t.startsAt])).toEqual([
            ['dm-101', '08:50', '2026-12-24T00:50:00.000Z'],
            ['dm-102', '13:50', '2026-12-24T05:50:00.000Z'],
        ]);
        f.partner.day.mockResolvedValueOnce({ currency: 'MYR', teeTimes: [partnerTeeTime({ id: '103', time: '17:59' }), partnerTeeTime({ id: '104', time: '19:59' }), partnerTeeTime({ id: '105', time: '20:00' })] });
        expect((await ask({ date: '2026-12-23' }))!.teeTimes.map((t) => t.id)).toEqual(['dm-105']);
    });

    it('answers a closed day with no tee times, without asking for them', async () => {
        expect(await ask({ date: '2026-12-25' })).toMatchObject({ date: '2026-12-25', teeTimes: [] });
        expect(f.partner.day).not.toHaveBeenCalled();
    });

    it('answers a day outside its open days for the first of them', async () => {
        expect((await ask({ date: '2027-03-01' }))?.date).toBe('2026-12-23');
        expect((await ask({ date: '2026-12-01' }))?.date).toBe('2026-12-23');
    });

    it('lets every day of its window be picked when its open days cannot be had', async () => {
        f.partner.openDays.mockResolvedValueOnce([{ date: '2026-12-24', price: 230 }]).mockResolvedValueOnce(null).mockResolvedValueOnce([]);
        expect(await ask({ date: '2027-02-20' })).toMatchObject({ openDates: null, firstDate: '2026-12-23', lastDate: '2027-02-20', date: '2027-02-20' });
        expect(f.partner.day).toHaveBeenCalledWith('c-1', '2027-02-20');
    });

    it('with no open day in its window, answers today, empty, without asking', async () => {
        f.partner.openDays.mockResolvedValue([]);
        expect(await ask()).toMatchObject({ date: '2026-12-23', firstDate: '2026-12-23', lastDate: '2026-12-23', openDates: [], teeTimes: [] });
        expect(f.partner.day).not.toHaveBeenCalled();
    });

    it('prices each tee time for the party as the partner charges it, with what is paid at the course', async () => {
        const [t] = (await ask({ date: '2026-12-24', players: 3 }))!.teeTimes;
        expect(t).toMatchObject({
            spotsLeft: 4, allInPerPlayer: 230, currency: 'MYR',
            partner: {
                minPlayers: 2, holes: 18, partyTotal: 790,
                local: { currency: 'MYR', partyTotal: 790 },
                priceGroups: [],
                payAtCourse: [{ label: 'Caddy', amount: 90, currency: 'MYR', sharedBy: 2 }],
                note: 'Green fee, buggy and insurance included.',
            },
        });
        expect(rates).not.toHaveBeenCalled();
    });

    it("restates prices in the visitor's currency, and keeps what the partner will charge", async () => {
        rates.mockResolvedValue({ ...RATES, rates: { ...RATES.rates, MYR: 0.25 }, fetchedAt: AT.getTime() });
        const [t] = (await ask({ date: '2026-12-24', currency: 'usd' }))!.teeTimes;
        expect(t).toMatchObject({ allInPerPlayer: 57.5, currency: 'USD', partner: { partyTotal: 115, local: { currency: 'MYR', partyTotal: 460 } } });
    });

    it("keeps prices in the course's currency when they cannot be restated", async () => {
        rates.mockResolvedValue(null);
        const [t] = (await ask({ date: '2026-12-24', currency: 'KRW' }))!.teeTimes;
        expect(t).toMatchObject({ allInPerPlayer: 230, currency: 'MYR', partner: { partyTotal: 460 } });
    });

    it('has no hole count for a simulator bay', async () => {
        f.partner.day.mockResolvedValue({ currency: 'MYR', teeTimes: [partnerTeeTime({ holes: 0 })] });
        expect((await ask({ date: '2026-12-24' }))!.teeTimes[0].partner?.holes).toBeNull();
    });

    it("fails as unavailable when the partner's tee times cannot be had", async () => {
        f.partner.day.mockRejectedValue(new PartnerUnavailableError('Deemples answered 500'));
        await expect(ask({ date: '2026-12-24' })).rejects.toBeInstanceOf(PartnerUnavailableError);
    });

    const dayPrice = (price: number) => f.partner.openDays.mockImplementation(async (_id, month) => (month === '2026-12' ? [{ date: '2026-12-24', price }] : []));
    const greenFees = (...amounts: number[]) => f.partner.day.mockResolvedValue({ currency: 'MYR', teeTimes: amounts.map((amount, i) =>
        partnerTeeTime({ id: String(101 + i), time: `1${i}:00`, tiers: [{ label: 'Green Fee', amount }] })) });

    it('logs a day priced far from all its tee times: a misread number or currency', async () => {
        dayPrice(500);
        await ask({ date: '2026-12-24' });
        expect(log.warn).toHaveBeenCalledWith('[golf-partner] price differs', { course: 'palm-ridge-golf-club', date: '2026-12-24', cheapest: 230, dearest: 230, theirs: 500 });
        log.warn.mockClear();
        dayPrice(100);
        await ask({ date: '2026-12-24' });
        expect(log.warn).toHaveBeenCalledTimes(1);
        log.warn.mockClear();
        dayPrice(230);
        await ask({ date: '2026-12-24' });
        expect(log.warn).not.toHaveBeenCalled();
    });

    it("lets a day's price be its own rate's, as Deemples prices days (sandbox, 2026-12-29)", async () => {
        greenFees(100, 155, 145); // 9 holes, an 18-hole morning, an 18-hole afternoon: the day at the afternoon's
        dayPrice(145);
        await ask({ date: '2026-12-24' });
        greenFees(85, 110); // the day above every tee time listed
        dayPrice(130);
        await ask({ date: '2026-12-24' });
        greenFees(163, 102); // 18 holes over 9
        dayPrice(163);
        await ask({ date: '2026-12-24' });
        f.partner.day.mockResolvedValue({ currency: 'MYR', teeTimes: [
            partnerTeeTime({ tiers: [{ label: 'Resident', amount: 200 }, { label: 'Visitor', amount: 230 }] }),
        ] });
        dayPrice(230);
        await ask({ date: '2026-12-24' });
        expect(log.warn).not.toHaveBeenCalled();
    });

    it('is the partner course behind a draft of ours with the same slug', async () => {
        f.courses.findBySlug.mockResolvedValue(course({ slug: 'palm-ridge-golf-club', status: 'draft' }));
        expect(await ask()).toMatchObject({ timezone: 'Etc/GMT-8' });
    });

    it('is not offered at a slug that is neither ours nor a partner course', async () => {
        f.partner.course.mockResolvedValue(null);
        expect(await ask()).toBeNull();
    });
});
