import { z } from 'zod';
import { GOLF_AMENITIES, slugify, type GolfAmenity } from '@/lib/golf/courseInput';
import { isIsoDate, isValidTimeZone } from '@/lib/golf/time';
import {
    PARTNER_ID_PREFIX,
    type DroppedItem, type PartnerAddOn, type PartnerCourse, type PartnerOpenDay, type PartnerTeeTime,
} from '@/lib/golf/partner/types';

/**
 * Deemples' answers read into ours (app-v2 spec 2026-12-23-golf-deemples-partner §4, §6.4–6.5). Only
 * the fields we use are named; the rest is ignored. Each course and each tee time is read on its own,
 * so one we cannot use is dropped with a reason and the others are kept.
 */

/** How far ahead a partner's tee times are shown, in days from today. */
export const PARTNER_WINDOW_DAYS = 60;

const Amount = z.union([z.number(), z.string()]);

export const DeemplesCourse = z.object({
    id:                z.string().trim().min(1),
    name:              z.string().trim().min(1),
    location:          z.string().nullish(),
    city:              z.string().nullish(),
    country:           z.string().nullish(),
    country_code:      z.string().trim().regex(/^[A-Za-z]{2,3}$/),
    currency:          z.string().regex(/^[A-Z]{3}$/),
    approximate_price: Amount.nullish(),
    course_time_zone:  z.string(),
    course_type:       z.string().nullish(),
    image:             z.array(z.string()).nullish(),
    // A PHP backend sends an empty map as [], which would otherwise drop the whole course.
    course_facilities: z.preprocess(
        (v) => (Array.isArray(v) ? {} : v),
        z.record(z.string(), z.object({ value: z.boolean().nullish() })).nullish(),
    ),
});
export type DeemplesCourse = z.infer<typeof DeemplesCourse>;

export const DeemplesOpenDay = z.object({ date: z.string(), price: Amount.nullish() });
export type DeemplesOpenDay = z.infer<typeof DeemplesOpenDay>;

const DeemplesTier = z.object({ label: z.string().trim().min(1), value: Amount });

const DeemplesAddOn = z.object({
    name:            z.string().trim().min(1),
    payment_method:  z.string(),
    is_required:     z.boolean(),
    is_shared:       z.boolean().nullish(),
    shared_capacity: z.number().int().positive().nullish(),
    price_per_unit:  Amount,
});

export const DeemplesTeeTime = z.object({
    id:                 z.union([z.number(), z.string()]),
    time:               z.string().regex(/^\d{2}:\d{2}(?::\d{2})?$/),
    no_of_holes:        z.number().int().min(0),
    available_pax:      z.number().int().min(0),
    min_number_players: z.number().int().min(1).nullish(),
    note:               z.string().nullish(),
    prices:             z.array(DeemplesTier),
    add_ons:            z.array(DeemplesAddOn).nullish(),
});
export type DeemplesTeeTime = z.infer<typeof DeemplesTeeTime>;

/** What an odd-sized party pays on top, for one hole count. */
export const DeemplesOddPlayerSurcharge = z.object({
    no_of_holes:           z.number().int(),
    amount_per_odd_player: Amount,
});
export type DeemplesOddPlayerSurcharge = z.infer<typeof DeemplesOddPlayerSurcharge>;

/** Read, or why not. */
export type Read<T> = { ok: true; value: T } | { ok: false; dropped: DroppedItem };

/** A figure Deemples may send as text with separators ("5,800"). */
function toNumber(raw: number | string | null | undefined): number | null {
    if (raw == null) return null;
    const n = typeof raw === 'number' ? raw : Number(raw.replace(/,/g, '').trim() || Number.NaN);
    return Number.isFinite(n) ? n : null;
}

/** A price, or null for one that is missing, unreadable or nothing. */
export function priceOf(raw: number | string | null | undefined): number | null {
    const n = toNumber(raw);
    return n != null && n > 0 ? n : null;
}

const COUNTRIES: Record<string, string> = {
    MY: 'Malaysia', TH: 'Thailand', VN: 'Vietnam', SG: 'Singapore', ID: 'Indonesia', BN: 'Brunei', BRN: 'Brunei',
};

/** The country by its code, which Deemples keeps reliably (its `country` text can be an island's name). */
export function countryName(code: string, given: string | null | undefined): string | null {
    return COUNTRIES[code.toUpperCase()] ?? (given?.trim() || null);
}

/** Malaysia's pages are under /my; every other country's under /<code>-en: /th-en, /brn-en. */
export function countryPath(code: string): string {
    const c = code.toLowerCase();
    return c === 'my' ? 'my' : `${c}-en`;
}

/** "+8" as an IANA zone. Etc/GMT-8 is eight hours ahead of UTC: the sign is the other way round. Whole hours only. */
export function offsetZone(raw: string): string | null {
    const m = /^([+-])?(\d{1,2})(?::?00)?$/.exec(raw.trim());
    if (!m) return null;
    const hours = Number(m[2]);
    const zone = hours === 0 ? 'Etc/GMT' : `Etc/GMT${m[1] === '-' ? '+' : '-'}${hours}`;
    return isValidTimeZone(zone) ? zone : null;
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The slug Deemples' own course pages use. The API does not give it; the course's photo file names do
 * (…/courses/<slug>-<digits>.webp), and it differs from the name made into a slug for about one course
 * in ten (spec §4). Null when the cover photo is not named that way.
 */
export function deemplesSlug(imageUrl: string | undefined): string | null {
    if (!imageUrl) return null;
    let file: string;
    try {
        file = new URL(imageUrl).pathname.split('/').pop() ?? '';
    } catch {
        return null;
    }
    const slug = /^(.+)-\d+\.[a-z0-9]+$/i.exec(file)?.[1].toLowerCase() ?? null;
    return slug && SLUG.test(slug) ? slug : null;
}

/**
 * The course's page on Deemples, linked directly: /my/course/<slug> for another country's course does
 * redirect to the right page, but drops our tags on the way. Without the slug we cannot be sure of the
 * page, so the country's home page.
 */
export function bookUrl(siteUrl: string, code: string, slug: string | null): string {
    const home = `${siteUrl.replace(/\/+$/, '')}/${countryPath(code)}`;
    return slug ? `${home}/course/${slug}` : home;
}

const AMENITIES: Record<string, GolfAmenity> = {
    caddies: 'caddie', buggies: 'cart', coaches: 'lessons', driving_range: 'driving_range',
    putting_green: 'putting_green', restaurant: 'restaurant', pro_shop: 'pro_shop', night_golf: 'night_golf',
};

/** The facilities a course has that we have words for, in our order. ("Golf Club" is too unclear to name.) */
function amenitiesOf(facilities: DeemplesCourse['course_facilities']): GolfAmenity[] {
    const has = new Set(Object.entries(facilities ?? {}).filter(([, f]) => f.value).map(([key]) => AMENITIES[key]));
    return GOLF_AMENITIES.filter((a) => has.has(a));
}

const isHttps = (url: string) => {
    try {
        return new URL(url).protocol === 'https:';
    } catch {
        return false;
    }
};

/** One of Deemples' courses as ours, or why it cannot be shown. */
export function toPartnerCourse(raw: DeemplesCourse, siteUrl: string, fetchedAt: string): Read<PartnerCourse> {
    const named = { id: raw.id, name: raw.name };
    const timezone = offsetZone(raw.course_time_zone);
    if (!timezone) return { ok: false, dropped: { ...named, reason: 'unreadable_time_zone', detail: raw.course_time_zone } };
    const country = countryName(raw.country_code, raw.country);
    if (!country) return { ok: false, dropped: { ...named, reason: 'no_country', detail: raw.country_code } };

    const imageUrls = (raw.image ?? []).filter(isHttps);
    const theirs = deemplesSlug(imageUrls[0]);
    const slug = theirs ?? slugify(raw.name);
    if (!slug) return { ok: false, dropped: { ...named, reason: 'no_slug' } };

    return {
        ok: true,
        value: {
            id:                `${PARTNER_ID_PREFIX}${raw.id}`,
            slug,
            name:              raw.name,
            country,
            city:              raw.city?.trim() ?? '',
            address:           raw.location?.trim() || null,
            description:       '',
            holes:             null,
            par:               null,
            greenFeeFrom:      priceOf(raw.approximate_price),
            currency:          raw.currency,
            imageUrls,
            amenities:         amenitiesOf(raw.course_facilities),
            status:            'published',
            createdAt:         fetchedAt,
            updatedAt:         fetchedAt,
            timezone,
            bookingWindowDays: PARTNER_WINDOW_DAYS,
            freeCancelHours:   0,
            scheduleCount:     0,
            bookable:          true,
            venue:             raw.course_type === 'indoorGolf' ? 'indoor' : 'course',
            partner:           { id: 'deemples', name: 'Deemples', bookUrl: bookUrl(siteUrl, raw.country_code, theirs) },
        },
    };
}

/** Two of Deemples' courses with one slug: the first by Deemples' id keeps it, the next are -2, -3 (on our pages only). */
export function withUniqueSlugs(courses: PartnerCourse[]): PartnerCourse[] {
    const seen = new Map<string, number>();
    return [...courses].sort((a, b) => a.id.localeCompare(b.id)).map((c) => {
        const n = (seen.get(c.slug) ?? 0) + 1;
        seen.set(c.slug, n);
        return n === 1 ? c : { ...c, slug: `${c.slug}-${n}` };
    });
}

export function toOpenDay(raw: DeemplesOpenDay): PartnerOpenDay | null {
    return isIsoDate(raw.date) ? { date: raw.date, price: priceOf(raw.price) } : null;
}

const PAYMENTS: Record<string, PartnerAddOn['payment']> = {
    included_in_price: 'included', online: 'online', at_the_counter: 'at_course',
};

/** One of Deemples' tee times as ours, or why not: no price, or a required add-on we cannot read. */
export function toPartnerTeeTime(raw: DeemplesTeeTime, surcharges: DeemplesOddPlayerSurcharge[]): Read<PartnerTeeTime> {
    const time = raw.time.slice(0, 5);
    const named = { id: String(raw.id), name: time };
    const tiers = raw.prices.flatMap((p) => {
        const amount = priceOf(p.value);
        return amount ? [{ label: p.label, amount }] : [];
    });
    if (tiers.length === 0) return { ok: false, dropped: { ...named, reason: 'no_price' } };

    const addOns: PartnerAddOn[] = [];
    for (const a of raw.add_ons ?? []) {
        const payment = PAYMENTS[a.payment_method];
        const amount = toNumber(a.price_per_unit);
        if (!payment || amount == null || amount < 0) {
            // An optional one is the golfer's to add on Deemples; a required one we cannot read would make our price wrong.
            if (a.is_required) return { ok: false, dropped: { ...named, reason: 'unreadable_add_on', detail: `${a.name}: ${a.payment_method}` } };
            continue;
        }
        addOns.push({ label: a.name, payment, required: a.is_required, amount, sharedBy: a.is_shared ? (a.shared_capacity ?? 1) : 1 });
    }

    const surcharge = surcharges.find((s) => s.no_of_holes === raw.no_of_holes);
    return {
        ok: true,
        value: {
            id:                 String(raw.id),
            time,
            holes:              raw.no_of_holes,
            spotsLeft:          raw.available_pax,
            minPlayers:         raw.min_number_players ?? 1,
            tiers,
            addOns,
            oddPlayerSurcharge: surcharge ? priceOf(surcharge.amount_per_odd_player) : null,
            note:               raw.note?.trim() || null,
        },
    };
}
