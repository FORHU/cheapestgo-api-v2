import { logger } from '@/lib/logger';
import { cacheGetJson, cacheSetJson } from '@/lib/referrals/cache';
import { CALLS_PER_MINUTE, takeCall } from '@/lib/golf/partner/budget';
import { visiblePartnerCourses, type HiddenPartnerCourse, type OurCourse } from '@/lib/golf/partner/merge';
import { golfPartner } from '@/lib/golf/partner/provider';
import {
    PartnerUnavailableError,
    type GolfPartnerProvider, type PartnerCourse, type PartnerDay, type PartnerOpenDay,
} from '@/lib/golf/partner/types';

/**
 * A golf partner's courses and tee times as the storefront needs them (CONTEXT.md, "Partner
 * Course"; app-v2 spec 2026-12-23-golf-deemples-partner §6.6–6.9): asked for as pages need them,
 * kept so that pages rarely wait, and never more than CALLS_PER_MINUTE calls a minute between every
 * process.
 *
 *   The course list    in memory, and in Redis for KEEP_SECONDS so a restart starts warm. Fresh for
 *                      FRESH_MS; after that it is still answered while one refresh runs behind it.
 *                      With no copy at all the page waits up to LIST_TIMEOUT_MS, then shows our own
 *                      courses only, and the partner is not asked again for BACK_OFF_MS.
 *   A month's days     kept OPEN_DAYS_TTL_SECONDS; when they cannot be had, null: every day can be picked.
 *   A day's tee times  kept DAY_TTL_SECONDS, before prices, which depend on the party and the
 *                      currency; when they cannot be had, a PartnerUnavailableError (503).
 *
 * The same question asked twice at once makes one call. A made-up partner (GOLF_PARTNER=mock) is
 * kept in memory only and spends no budget. Every failed call, every course or tee time dropped and
 * every refresh is a line in the log; keys and tokens never are.
 */
export const LIST_TIMEOUT_MS = 10_000;
export const CALL_TIMEOUT_MS = 5_000;
export const FRESH_MS = 6 * 60 * 60 * 1000;
export const KEEP_SECONDS = 7 * 24 * 60 * 60;
export const BACK_OFF_MS = 60_000;
export const OPEN_DAYS_TTL_SECONDS = 30 * 60;
export const DAY_TTL_SECONDS = 5 * 60;
export const LIST_KEY = 'golf:partner:deemples:courses:v1';

interface ListCopy {
    fetchedAt: number;
    /** The site its Book links open: a copy made for the sandbox is not answered once live. */
    siteUrl:   string;
    courses:   PartnerCourse[];
}

let copy: ListCopy | null = null;
let refreshing: Promise<ListCopy | null> | null = null;
let failedAt = 0;
const inFlight = new Map<string, Promise<unknown>>();
const clashesLogged = new Set<string>();

/** The partner's courses as the storefront shows them: none without a partner, or before a first copy. */
export async function partnerCourses(): Promise<PartnerCourse[]> {
    const provider = golfPartner();
    if (!provider) return [];
    if (copy?.siteUrl !== provider.siteUrl) copy = await keptCopy(provider);
    const backingOff = Date.now() - failedAt < BACK_OFF_MS;
    if (copy) {
        if (Date.now() - copy.fetchedAt >= FRESH_MS && !backingOff) void refresh(provider);
        return copy.courses;
    }
    if (backingOff) return [];
    return (await refresh(provider))?.courses ?? [];
}

/** The days a partner course has tee times in a month ("2027-01"); null when they cannot be had. */
export async function partnerOpenDays(courseId: string, month: string): Promise<PartnerOpenDay[] | null> {
    const provider = golfPartner();
    if (!provider) return null;
    try {
        return await kept(provider, `golf:partner:deemples:dates:${courseId}:${month}`, OPEN_DAYS_TTL_SECONDS, () =>
            ask(provider, 'open_days', CALL_TIMEOUT_MS, (signal) => provider.openDays(courseId, month, signal)));
    } catch {
        return null;
    }
}

/** A partner course's tee times on one day, in its currency; a PartnerUnavailableError when they cannot be had. */
export async function partnerDay(courseId: string, date: string): Promise<PartnerDay> {
    const provider = golfPartner();
    if (!provider) throw new PartnerUnavailableError('No golf partner is set up');
    try {
        return await kept(provider, `golf:partner:deemples:day:${courseId}:${date}`, DAY_TTL_SECONDS, async () => {
            const { day, dropped } = await ask(provider, 'day', CALL_TIMEOUT_MS, (signal) => provider.day(courseId, date, signal));
            for (const d of dropped) logger.warn('[golf-partner] dropped', { what: 'tee_time', courseId, date, ...d });
            return day;
        });
    } catch (err) {
        throw err instanceof PartnerUnavailableError ? err : new PartnerUnavailableError(reasonOf(err));
    }
}

/** The partner course at a page slug, unless one of ours is that course (spec §6.5, rule 5). */
export async function partnerCourseAt(slug: string, ours: () => Promise<OurCourse[]>): Promise<PartnerCourse | null> {
    const course = (await partnerCourses()).find((c) => c.slug === slug);
    if (!course) return null;
    const { visible, hidden } = visiblePartnerCourses([course], await ours());
    logClashes(hidden);
    return visible[0] ?? null;
}

/** Each partner course hidden behind one of ours, once a process. */
export function logClashes(hidden: HiddenPartnerCourse[]): void {
    for (const h of hidden) {
        if (clashesLogged.has(h.slug)) continue;
        clashesLogged.add(h.slug);
        logger.info('[golf-partner] clash hidden', { ...h });
    }
}

/** For tests. */
export function forgetPartnerCopies(): void {
    copy = null;
    refreshing = null;
    failedAt = 0;
    inFlight.clear();
    clashesLogged.clear();
}

/** Redis's copy, when it was made for this partner's site. A made-up partner keeps none. */
async function keptCopy(provider: GolfPartnerProvider): Promise<ListCopy | null> {
    if (provider.mode !== 'live') return null;
    const kept = await cacheGetJson<ListCopy>(LIST_KEY);
    const usable = kept && typeof kept.fetchedAt === 'number' && Array.isArray(kept.courses) && kept.siteUrl === provider.siteUrl;
    return usable ? kept : null;
}

/** One refresh at a time in a process. Never fails: a failure is logged, and backs off. */
function refresh(provider: GolfPartnerProvider): Promise<ListCopy | null> {
    refreshing ??= fetchList(provider).finally(() => {
        refreshing = null;
    });
    return refreshing;
}

async function fetchList(provider: GolfPartnerProvider): Promise<ListCopy | null> {
    const started = Date.now();
    try {
        const { courses, dropped } = await ask(provider, 'courses', LIST_TIMEOUT_MS, (signal) => provider.courses(signal));
        const fresh: ListCopy = { fetchedAt: Date.now(), siteUrl: provider.siteUrl, courses };
        copy = fresh;
        failedAt = 0;
        if (provider.mode === 'live') await cacheSetJson(LIST_KEY, fresh, KEEP_SECONDS);
        for (const d of dropped) logger.warn('[golf-partner] dropped', { what: 'course', ...d });
        logger.info('[golf-partner] courses refreshed', { mode: provider.mode, kept: courses.length, dropped: dropped.length, ms: Date.now() - started });
        return fresh;
    } catch {
        failedAt = Date.now(); // ask() has said why
        return null;
    }
}

/** Kept in Redis for `ttl` (a live partner's only), and asked once however many ask at once. */
async function kept<T>(provider: GolfPartnerProvider, key: string, ttl: number, get: () => Promise<T>): Promise<T> {
    const live = provider.mode === 'live';
    if (live) {
        const hit = await cacheGetJson<T>(key);
        if (hit != null) return hit;
    }
    const shared = inFlight.get(key) as Promise<T> | undefined;
    if (shared) return shared;
    const asking = get().then(async (value) => {
        if (live) await cacheSetJson(key, value, ttl);
        return value;
    });
    inFlight.set(key, asking);
    asking.finally(() => inFlight.delete(key)).catch(() => undefined);
    return asking;
}

/** One call to the partner: inside the budget, against the clock, and logged when it fails. */
async function ask<T>(provider: GolfPartnerProvider, call: string, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (provider.mode === 'live' && !(await takeCall())) {
        logger.warn('[golf-partner] over budget', { call, perMinute: CALLS_PER_MINUTE });
        throw new Error(`Over the budget of ${CALLS_PER_MINUTE} calls a minute`);
    }
    const started = Date.now();
    try {
        return await run(AbortSignal.timeout(timeoutMs));
    } catch (err) {
        logger.warn('[golf-partner] call failed', { call, ms: Date.now() - started, err: reasonOf(err) });
        throw err;
    }
}

const reasonOf = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
