/**
 * Tee times (CONTEXT.md, "Golf Course"): made from a course's schedules on its own clock, listed only
 * past the lead time the team needs and inside the course's booking window, and priced all-in per
 * player in the currency the visitor chose (v1 ADR-0047, ADR-0051).
 *
 * A partner course's tee times ("Partner Course") are the partner's: its open days and its tee times
 * on a day, asked for through golfPartner.service, priced as the partner charges them, and booked on
 * its site. Their ids (`dm-…`) are not ours, and our bookings refuse them.
 *
 * Nothing is held or sold here; piece 2b's bookings take spots from these tee times.
 */

import { AppError } from '@/middleware/error.middleware';
import { logger } from '@/lib/logger';
import { makeStrictConverter } from '@/lib/payments/convertStrict';
import { roundToCurrency } from '@/lib/pricing';
import { expandSchedule } from '@/lib/golf/schedule';
import { addDays, localDate, localTime, zonedTimeToUtc } from '@/lib/golf/time';
import { MIN_LEAD_HOURS, PARTNER_MIN_LEAD_HOURS, listingRange, spacedForParty } from '@/lib/golf/rules';
import { quoteGolf } from '@/lib/golf/quote';
import { partnerPrice, type PartnerPrice } from '@/lib/golf/partner/pricing';
import { partnerCourseId, type PartnerCourse, type PartnerDay, type PartnerOpenDay, type PartnerTeeTime } from '@/lib/golf/partner/types';
import type { ScheduleInput } from '@/lib/golf/scheduleInput';
import { ExchangeRatesService, type RatesResult } from '@/services/exchange-rates.service';
import { partnerCourseAt, partnerDay, partnerOpenDays } from '@/services/golfPartner.service';
import { GolfRepository, type GolfCourse } from '@/repositories/golf.repository';
import {
    GolfTeeTimesRepository,
    type NewTeeTime,
    type ScheduleDeleteFacts,
    type TeeTimeSchedule,
} from '@/repositories/golfTeeTimes.repository';

type TeeTimeStore = Pick<GolfTeeTimesRepository,
    'listSchedules' | 'createSchedule' | 'deleteSchedule' | 'generationSources' | 'insertTeeTimes'
    | 'listDayTeeTimes' | 'openTeeTimeDates'>;
type CourseLookup = Pick<GolfRepository, 'findById' | 'findBySlug'>;

const UUID     = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCY = /^[A-Z]{3}$/;
const HOUR     = 3_600_000;

/** One tee time as the course page shows it. Unpriced only when its price cannot be converted. */
export interface TeeTimeOffer {
    id:             string;
    startsAt:       string;
    /** "07:30" on the course's clock. */
    localTime:      string;
    spotsLeft:      number;
    allInPerPlayer: number | null;
    currency:       string | null;
    /** A partner's tee time: what the partner charges and needs. Null for ours. */
    partner:        PartnerOfferDetails | null;
}

/** What the course page needs to send a golfer to a partner's tee time (app-v2 spec §6.10). */
export interface PartnerOfferDetails {
    minPlayers:  number;
    /** Null for a simulator bay. */
    holes:       number | null;
    /** The party's total, in the offer's currency. */
    partyTotal:  number;
    /** What the partner will charge, in the course's currency. */
    local:       { currency: string; partyTotal: number };
    /** Each price group per player, in the offer's currency, when the partner has more than one. */
    priceGroups: { label: string; perPlayer: number }[];
    /** Paid at the course on the day, in the course's currency: listed, never added. */
    payAtCourse: { label: string; amount: number; currency: string; sharedBy: number | null }[];
    /** The partner's own words, shown as plain text. */
    note:        string | null;
}

export interface Availability {
    timezone:  string;
    /** The course-local date answered, which may be the nearest end of the range to the one asked. */
    date:      string;
    firstDate: string;
    lastDate:  string;
    players:   number;
    /**
     * The days with tee times: ours, the days with an open tee time with a spot left; a partner's,
     * as it said. Null when a partner could not say, and then every day of the range can be picked.
     */
    openDates: string[] | null;
    teeTimes:  TeeTimeOffer[];
}

type DayQuery = { date?: string; players: number; currency?: string };

/** Where a partner course and its days come from (golfPartner.service); replaceable in tests. */
export interface PartnerSource {
    course(slug: string): Promise<PartnerCourse | null>;
    openDays(courseId: string, month: string): Promise<PartnerOpenDay[] | null>;
    day(courseId: string, date: string): Promise<PartnerDay>;
}

let catalogue: GolfRepository | null = null;
const partnerSource: PartnerSource = {
    // Whether a partner course is one of ours is asked of all of our published courses.
    course:   (slug) => partnerCourseAt(slug, () => (catalogue ??= new GolfRepository()).listPublished()),
    openDays: partnerOpenDays,
    day:      partnerDay,
};

/** R3: a published course keeps at least one schedule, so it stays bookable. */
const keepsLastPublishedSchedule = ({ status, scheduleCount }: ScheduleDeleteFacts) =>
    !(status === 'published' && scheduleCount <= 1);

export class GolfTeeTimesService {
    constructor(
        private readonly repo: TeeTimeStore = new GolfTeeTimesRepository(),
        private readonly courses: CourseLookup = new GolfRepository(),
        private readonly rates: () => Promise<RatesResult | null> = () => new ExchangeRatesService().getLiveRates(),
        private readonly partner: PartnerSource = partnerSource,
    ) {}

    /** A course's schedules, or null for a course that is not there. */
    async listSchedules(courseId: string): Promise<TeeTimeSchedule[] | null> {
        if (!UUID.test(courseId) || !(await this.courses.findById(courseId))) return null;
        return this.repo.listSchedules(courseId);
    }

    /** Add a schedule and make its tee times at once. Null for a course that is not there. */
    async addSchedule(courseId: string, input: ScheduleInput, now = new Date()): Promise<{ schedule: TeeTimeSchedule; created: number } | null> {
        if (!UUID.test(courseId)) return null;
        const course = await this.courses.findById(courseId);
        if (!course) return null;
        if (!course.timezone) {
            const message = "Set the course's time zone before adding tee-time schedules: tee times are made on its clock.";
            throw new AppError(409, message, 'NO_TIMEZONE', { details: { timezone: [message] } });
        }
        const schedule = await this.repo.createSchedule(courseId, input);
        const created = await this.generate({ courseId, now });
        return { schedule, created };
    }

    /** Delete a schedule and its future tee times. False for one that is not there. */
    async removeSchedule(courseId: string, scheduleId: string): Promise<boolean> {
        if (!UUID.test(courseId) || !UUID.test(scheduleId)) return false;
        const outcome = await this.repo.deleteSchedule(courseId, scheduleId, keepsLastPublishedSchedule);
        if (outcome === 'refused') {
            throw new AppError(409,
                'This is the last tee-time schedule of a published course. Unpublish the course before deleting it.',
                'LAST_SCHEDULE');
        }
        return outcome === 'deleted';
    }

    /**
     * Make the tee times every schedule produces from now to the end of its course's window, for one
     * course or all of them. Existing tee times are left as they are. A course that fails is logged
     * and skipped, so one bad course cannot stop the rest. Returns how many were made.
     */
    async generate({ courseId, now = new Date() }: { courseId?: string; now?: Date } = {}): Promise<number> {
        const byCourse = new Map<string, NewTeeTime[]>();
        for (const s of await this.repo.generationSources(courseId)) {
            const rows = byCourse.get(s.courseId) ?? [];
            for (const startsAt of expandSchedule(s, s.timezone, localDate(now, s.timezone), s.windowDays)) {
                if (startsAt.getTime() <= now.getTime()) continue;
                rows.push({ courseId: s.courseId, scheduleId: s.id, startsAt, spots: s.spots, pricePerPlayer: s.pricePerPlayer, currency: s.currency });
            }
            byCourse.set(s.courseId, rows);
        }

        let created = 0;
        for (const [id, rows] of byCourse) {
            // Overlapping schedules name the same start more than once; the first one listed keeps it.
            const unique = [...new Map(rows.map((r) => [r.startsAt.getTime(), r])).values()];
            try {
                created += await this.repo.insertTeeTimes(unique);
            } catch (err) {
                console.error(`[golf] tee-time generation failed for course ${id}:`, (err as Error)?.message);
            }
        }
        return created;
    }

    /**
     * The open tee times on one course-local date. Null for a slug that is neither a published,
     * bookable course of ours nor a partner course. Ours: spaced for this party, a round apart, so a
     * smaller party, who play faster, are offered more of them; a missing date means the first date
     * that has an open tee time (tomorrow's morning tee times are often inside the lead time, so the
     * first date in range can be empty), or the first date in range when there are none; a date
     * outside the range is answered for the nearer end. A partner's: see partnerAvailability.
     */
    async availability(slug: string, query: DayQuery, now = new Date()): Promise<Availability | null> {
        const course = await this.courses.findBySlug(slug);
        if (course?.status === 'published') {
            return course.bookable && course.timezone ? this.ownAvailability(course, course.timezone, query, now) : null;
        }
        const theirs = await this.partner.course(slug);
        return theirs ? this.partnerAvailability(theirs, query, now) : null;
    }

    private async ownAvailability(course: GolfCourse, tz: string, { date, players, currency }: DayQuery, now: Date): Promise<Availability> {
        const { firstDate, lastDate } = listingRange(now, tz, course.bookingWindowDays);
        const earliest = now.getTime() + MIN_LEAD_HOURS * HOUR;
        const latest   = now.getTime() + (course.bookingWindowDays + 1) * 24 * HOUR;

        // The days with a tee time to offer. None at all, from a course that has schedules, means its tee
        // times ran out: they are topped up by a daily job (cron golf-generate-tee-times), and an
        // environment that does not run it — staging, until its scheduler is on — would otherwise show a
        // bookable course with nothing to book. Generating adds only what is missing, so this is safe to
        // repeat, and it runs only when the whole window is empty.
        const range = [new Date(earliest), new Date(latest)] as const;
        let openDates = await this.repo.openTeeTimeDates(course.id, ...range, tz);
        if (openDates.length === 0 && course.scheduleCount > 0) {
            const created = await this.generate({ courseId: course.id, now }).catch(() => 0);
            if (created > 0) openDates = await this.repo.openTeeTimeDates(course.id, ...range, tz);
        }

        // With no date asked, the first day with an open tee time (tomorrow's morning tee times are often
        // inside the lead time, so the first date in range can be empty), or the first date in range.
        const wanted = date ?? openDates[0] ?? firstDate;
        const day = wanted < firstDate ? firstDate : wanted > lastDate ? lastDate : wanted;

        const whole = await this.repo.listDayTeeTimes(course.id, zonedTimeToUtc(day, '00:00', tz), zonedTimeToUtc(addDays(day, 1), '00:00', tz));
        const open = spacedForParty(whole, players, course.holes).filter((t) =>
            t.status === 'open' && t.spotsLeft > 0 && t.startsAt.getTime() >= earliest && t.startsAt.getTime() < latest);

        const asked  = currency?.trim().toUpperCase();
        const charge = asked && CURRENCY.test(asked) ? asked : course.currency;
        // Rates are fetched once, and only when a price has to cross currencies: the fee's flat part is
        // in USD, so any other visitor currency needs them too.
        const needsRates = open.length > 0 && (charge !== 'USD' || open.some((t) => t.currency !== charge));
        // Rates are judged fresh against the same clock as everything else here. On the wall clock
        // instead, a listing asked about at a given `now` priced or not depending on the day it
        // was asked — the test pinned to 4 Nov stopped pricing on the 6th.
        const convert = makeStrictConverter(
            needsRates ? await this.rates().catch(() => null) : null,
            undefined,
            () => now.getTime(),
        );

        const teeTimes = open.map((t): TeeTimeOffer => {
            let allInPerPlayer: number | null = null;
            let shownIn: string | null = null;
            try {
                const quote = quoteGolf({
                    greenFeeTotal:  roundToCurrency(t.pricePerPlayer * players, t.currency),
                    currency:       t.currency,
                    chargeCurrency: charge,
                    convert,
                });
                allInPerPlayer = roundToCurrency(quote.total / players, quote.currency);
                shownIn = quote.currency;
            } catch {
                // No usable rate: shown without a price, never with a guessed one.
            }
            return {
                id:        t.id,
                startsAt:  t.startsAt.toISOString(),
                localTime: localTime(t.startsAt, tz),
                spotsLeft: t.spotsLeft,
                allInPerPlayer,
                currency:  shownIn,
                partner:   null,
            };
        });

        return { timezone: tz, date: day, firstDate, lastDate, players, openDates, teeTimes };
    }

    /**
     * A partner course's day (app-v2 spec §6.7): its open days in its window from today on its clock
     * (every day of the window when they cannot be had); the day asked when it is in their range, else
     * the first; none on a day known to be closed, without asking; and that day's tee times at least
     * PARTNER_MIN_LEAD_HOURS away, in time order, each priced for the party as the partner charges it — in the visitor's
     * currency when it can be restated, else in the course's. A PartnerUnavailableError when the
     * day's tee times cannot be had.
     */
    private async partnerAvailability(course: PartnerCourse, { date, players, currency }: DayQuery, now: Date): Promise<Availability> {
        const tz = course.timezone;
        const id = partnerCourseId(course);
        const today = localDate(now, tz);
        const end = addDays(today, course.bookingWindowDays - 1);

        const months = await Promise.all(monthsBetween(today, end).map((m) => this.partner.openDays(id, m)));
        const openDates = months.includes(null)
            ? null
            : [...new Set(months.flatMap((m) => (m ?? []).map((d) => d.date)))].filter((d) => d >= today && d <= end).sort();
        const firstDate = openDates ? (openDates[0] ?? today) : today;
        const lastDate = openDates ? (openDates[openDates.length - 1] ?? today) : end;
        const day = date && date >= firstDate && date <= lastDate ? date : firstDate;
        const answer = { timezone: tz, date: day, firstDate, lastDate, players, openDates };
        if (openDates && !openDates.includes(day)) return { ...answer, teeTimes: [] };

        const sheet = await this.partner.day(id, day);
        const local = sheet.currency;
        const asked = currency?.trim().toUpperCase();
        const to = asked && CURRENCY.test(asked) ? asked : local;
        const startsAt = (t: PartnerTeeTime) => zonedTimeToUtc(day, t.time, tz);
        const earliest = now.getTime() + PARTNER_MIN_LEAD_HOURS * HOUR;
        const open = sheet.teeTimes
            .filter((t) => startsAt(t).getTime() >= earliest)
            .sort((a, b) => a.time.localeCompare(b.time));
        const convert = makeStrictConverter(
            open.length > 0 && to !== local ? await this.rates().catch(() => null) : null,
            undefined,
            () => now.getTime(),
        );

        const teeTimes = open.map((t): TeeTimeOffer => {
            const price = partnerPrice(t, players, local);
            const shown = restated(price, local, to, convert);
            return {
                id:             `dm-${t.id}`,
                startsAt:       startsAt(t).toISOString(),
                localTime:      t.time,
                spotsLeft:      t.spotsLeft,
                allInPerPlayer: shown.perPlayer,
                currency:       shown.currency,
                partner: {
                    minPlayers:  t.minPlayers,
                    holes:       t.holes > 0 ? t.holes : null,
                    partyTotal:  shown.partyTotal,
                    local:       { currency: local, partyTotal: price.partyTotal },
                    priceGroups: shown.priceGroups,
                    payAtCourse: price.payAtCourse.map((p) => ({ ...p, currency: local })),
                    note:        t.note,
                },
            };
        });

        const theirPrice = months.flatMap((m) => m ?? []).find((d) => d.date === day)?.price;
        checkDayPrice(course.slug, day, sheet, theirPrice);
        return { ...answer, teeTimes };
    }
}

/** "2026-12", "2027-01", … from the month of one "YYYY-MM-DD" to the month of another. */
function monthsBetween(from: string, to: string): string[] {
    const months: string[] = [];
    let [year, month] = from.split('-').map(Number);
    let key = from.slice(0, 7);
    while (key <= to.slice(0, 7)) {
        months.push(key);
        [year, month] = month === 12 ? [year + 1, 1] : [year, month + 1];
        key = `${year}-${String(month).padStart(2, '0')}`;
    }
    return months;
}

/** A partner's price in the visitor's currency, or, when it cannot be restated, in the course's own. */
function restated(price: PartnerPrice, from: string, to: string, convert: (amount: number, from: string, to: string) => number) {
    const own = { currency: from, perPlayer: price.perPlayer, partyTotal: price.partyTotal, priceGroups: price.priceGroups };
    if (to === from) return own;
    try {
        const into = (amount: number) => roundToCurrency(convert(amount, from, to), to);
        return {
            currency:    to,
            perPlayer:   into(price.perPlayer),
            partyTotal:  into(price.partyTotal),
            priceGroups: price.priceGroups.map((g) => ({ label: g.label, perPlayer: into(g.perPlayer) })),
        };
    } catch {
        return own;
    }
}

/**
 * The partner's price for a day comes from its own rate card, not always from one of the day's tee
 * times: Deemples' sandbox (2026-12-29) priced days at their 18-hole rate over 9-hole times (163 for
 * 163 and 102), at an afternoon rate under the morning's (145 for 155, 145 and 100), and above every
 * tee time listed (130 for 110 and 85). So only a day's price far from all its tee times' — over twice
 * the dearest, or under half the cheapest — says we have read its prices wrong (a misread number or
 * currency), and the log says so early. Nothing on the page changes.
 */
function checkDayPrice(course: string, date: string, sheet: PartnerDay, theirs: number | null | undefined): void {
    if (theirs == null || sheet.teeTimes.length === 0) return;
    const prices = sheet.teeTimes.flatMap((t) => {
        const p = partnerPrice(t, 1, sheet.currency);
        return p.priceGroups.length > 0 ? p.priceGroups.map((g) => g.perPlayer) : [p.perPlayer];
    });
    const cheapest = Math.min(...prices);
    const dearest = Math.max(...prices);
    if (theirs > dearest * 2 || theirs < cheapest / 2) {
        logger.warn('[golf-partner] price differs', { course, date, cheapest, dearest, theirs });
    }
}
