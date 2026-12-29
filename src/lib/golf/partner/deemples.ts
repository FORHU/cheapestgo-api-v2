import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { logger } from '@/lib/logger';
import {
    DeemplesCourse, DeemplesOddPlayerSurcharge, DeemplesOpenDay, DeemplesTeeTime,
    toOpenDay, toPartnerCourse, toPartnerTeeTime, withUniqueSlugs,
} from '@/lib/golf/partner/normalize';
import type { DroppedItem, GolfPartnerProvider, PartnerCourse, PartnerDay, PartnerOpenDay } from '@/lib/golf/partner/types';

/**
 * Deemples' partner API (GOLF_PARTNER=deemples), read calls only: the golfer books and pays on
 * deemples.com (app-v2 spec 2026-12-23-golf-deemples-partner §4). Server to server: the secret key
 * signs each call's token and neither ever leaves this process or reaches a log.
 *
 *   GET /api/partners/v1/courses
 *   GET /api/partners/v1/courses/{id}/tee-times/available-dates?month=YYYY-MM
 *   GET /api/partners/v2/courses/{id}/tee-times?date=YYYY-MM-DD
 *
 * Every call carries `origin`, the host Deemples registered for our keys, and `access-token`: an
 * HMAC-SHA256 in hex of "{public key}-{DD-MM-YYYY}" under the secret key, the date being today's in UTC.
 * It changes at UTC midnight, so a call signed just before may be refused just after: one 401 is tried
 * again with a fresh token. A refusal after that (401, 403, 429) pauses every call for PAUSE_MS.
 * Answers come as { status, message, data }; `status: false` is a failure.
 */
export const PAUSE_MS = 60_000;

export interface DeemplesSettings {
    apiUrl:    string;
    siteUrl:   string;
    origin:    string;
    publicKey: string;
    secretKey: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The day's token: hex HMAC-SHA256 of "{public}-{DD-MM-YYYY}" (UTC) under the secret key. */
export function deemplesToken(publicKey: string, secretKey: string, now: Date): string {
    const day = `${pad(now.getUTCDate())}-${pad(now.getUTCMonth() + 1)}-${now.getUTCFullYear()}`;
    return createHmac('sha256', secretKey).update(`${publicKey}-${day}`).digest('hex');
}

const Envelope = z.object({ status: z.boolean(), message: z.string().nullish(), data: z.unknown() });
const CoursesData = z.object({ courses: z.array(z.unknown()) });
const OpenDaysData = z.object({ available_dates: z.array(z.unknown()) });
const DayData = z.object({
    course:                  z.object({ currency: z.string().regex(/^[A-Z]{3}$/) }),
    tee_times:               z.array(z.unknown()),
    single_rider_surcharges: z.array(z.unknown()).nullish(),
});

export class DeemplesProvider implements GolfPartnerProvider {
    readonly partner = 'deemples' as const;
    readonly mode = 'live' as const;

    private pausedUntil = 0;

    constructor(private readonly settings: DeemplesSettings) {}

    get siteUrl(): string {
        return this.settings.siteUrl;
    }

    async courses(signal: AbortSignal): Promise<{ courses: PartnerCourse[]; dropped: DroppedItem[] }> {
        const { courses: entries } = CoursesData.parse(await this.get('/api/partners/v1/courses', signal));
        const fetchedAt = new Date().toISOString();
        const courses: PartnerCourse[] = [];
        const dropped: DroppedItem[] = [];
        const kept = new Set<string>();
        for (const entry of entries) {
            const parsed = DeemplesCourse.safeParse(entry);
            if (!parsed.success) {
                dropped.push({ ...namedIn(entry), reason: 'unreadable', detail: issuePaths(parsed.error) });
                continue;
            }
            const read = toPartnerCourse(parsed.data, this.settings.siteUrl, fetchedAt);
            if (!read.ok) dropped.push(read.dropped);
            // The list can name one course twice; a second copy would be a second card with the same id.
            else if (kept.has(read.value.id)) dropped.push({ id: parsed.data.id, name: parsed.data.name, reason: 'repeated' });
            else {
                kept.add(read.value.id);
                courses.push(read.value);
            }
        }
        return { courses: withUniqueSlugs(courses), dropped };
    }

    async openDays(courseId: string, month: string, signal: AbortSignal): Promise<PartnerOpenDay[]> {
        const path = `/api/partners/v1/courses/${encodeURIComponent(courseId)}/tee-times/available-dates?month=${month}`;
        const { available_dates: entries } = OpenDaysData.parse(await this.get(path, signal));
        return entries.flatMap((entry) => {
            const parsed = DeemplesOpenDay.safeParse(entry);
            const day = parsed.success ? toOpenDay(parsed.data) : null;
            return day ? [day] : [];
        });
    }

    async day(courseId: string, date: string, signal: AbortSignal): Promise<{ day: PartnerDay; dropped: DroppedItem[] }> {
        const path = `/api/partners/v2/courses/${encodeURIComponent(courseId)}/tee-times?date=${date}`;
        const data = DayData.parse(await this.get(path, signal));
        const surcharges = (data.single_rider_surcharges ?? []).flatMap((s) => {
            const parsed = DeemplesOddPlayerSurcharge.safeParse(s);
            return parsed.success ? [parsed.data] : [];
        });
        const day: PartnerDay = { currency: data.course.currency, teeTimes: [] };
        const dropped: DroppedItem[] = [];
        for (const entry of data.tee_times) {
            const parsed = DeemplesTeeTime.safeParse(entry);
            if (!parsed.success) {
                dropped.push({ ...namedIn(entry), reason: 'unreadable', detail: issuePaths(parsed.error) });
                continue;
            }
            const read = toPartnerTeeTime(parsed.data, surcharges);
            if (read.ok) day.teeTimes.push(read.value);
            else dropped.push(read.dropped);
        }
        day.teeTimes.sort((a, b) => a.time.localeCompare(b.time));
        return { day, dropped };
    }

    /** When Deemples last refused us, the time it may be asked again; null when it may be now. */
    pausedUntilDate(): Date | null {
        return Date.now() < this.pausedUntil ? new Date(this.pausedUntil) : null;
    }

    private async get(path: string, signal: AbortSignal): Promise<unknown> {
        const what = path.split('?')[0];
        if (Date.now() < this.pausedUntil) throw new Error('Deemples refused us a moment ago; not asking yet');
        let res = await this.ask(path, signal);
        if (res.status === 401) res = await this.ask(path, signal);
        if (!res.ok) {
            if ([401, 403, 429].includes(res.status)) {
                this.pausedUntil = Date.now() + PAUSE_MS;
                logger.warn('[golf-partner] paused', { status: res.status, call: what, seconds: PAUSE_MS / 1000 });
            }
            throw new Error(`Deemples ${what} answered ${res.status}`);
        }
        const body = Envelope.parse(await res.json());
        if (!body.status) throw new Error(`Deemples ${what} said: ${body.message ?? 'no'}`);
        return body.data;
    }

    private ask(path: string, signal: AbortSignal): Promise<Response> {
        const { apiUrl, origin, publicKey, secretKey } = this.settings;
        return fetch(`${apiUrl.replace(/\/+$/, '')}${path}`, {
            headers: { accept: 'application/json', origin, 'access-token': deemplesToken(publicKey, secretKey, new Date()) },
            signal,
        });
    }
}

/** The id and name of an entry we could not read, when it has them as words. */
function namedIn(entry: unknown): Pick<DroppedItem, 'id' | 'name'> {
    const fields = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    const text = (v: unknown) => ((typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '' ? String(v).trim() : null);
    return { id: text(fields.id), name: text(fields.name) ?? text(fields.time) };
}

const issuePaths = (err: z.ZodError) => err.issues.map((i) => i.path.join('.')).join(', ');
