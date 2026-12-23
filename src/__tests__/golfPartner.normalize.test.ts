import { describe, it, expect } from 'vitest';
import {
    DeemplesCourse, DeemplesOddPlayerSurcharge, DeemplesOpenDay, DeemplesTeeTime,
    bookUrl, countryName, deemplesSlug, offsetZone, priceOf, toOpenDay, toPartnerCourse, toPartnerTeeTime, withUniqueSlugs,
} from '@/lib/golf/partner/normalize';
import { localTime } from '@/lib/golf/time';
import { deemplesCourse, deemplesTeeTime, img, oddPlayerSurcharge, partnerCourse } from './golfPartner.fixtures';

/**
 * Deemples' answers read into ours (spec §4, §6.4–6.5): what it sends that we use, what we make of
 * what it leaves out, and what we drop rather than show wrong.
 */

const SITE = 'https://site.example';
const AT = '2026-12-23T00:00:00.000Z';
const read = (raw: Record<string, unknown>) => toPartnerCourse(DeemplesCourse.parse(raw), SITE, AT);

describe('offsetZone', () => {
    it.each([['+8', 'Etc/GMT-8'], ['+7', 'Etc/GMT-7'], ['8', 'Etc/GMT-8'], ['-5', 'Etc/GMT+5'], ['0', 'Etc/GMT'], ['+08:00', 'Etc/GMT-8']])(
        'reads %s as %s', (raw, zone) => expect(offsetZone(raw)).toBe(zone),
    );

    it.each(['+5:30', 'Asia/Manila', '', '+15'])('refuses %j, which is not a whole-hour offset', (raw) => {
        expect(offsetZone(raw)).toBeNull();
    });

    it('names a zone the course clock works in: 00:50 UTC is 08:50 at +8', () => {
        expect(localTime(new Date('2026-12-24T00:50:00Z'), offsetZone('+8')!)).toBe('08:50');
    });
});

describe('deemplesSlug', () => {
    it("is the slug in the photo's file name", () => {
        expect(deemplesSlug(img('palm-ridge-golf-club'))).toBe('palm-ridge-golf-club');
        expect(deemplesSlug('https://img.example/courses/Palm-Ridge-1700000000.WEBP')).toBe('palm-ridge');
    });

    it.each([
        ['no photo', undefined],
        ['not an address', 'not a url'],
        ['a file without the number', 'https://img.example/courses/palm-ridge.webp'],
        ['a file with other characters', 'https://img.example/courses/palm_ridge-1700000000.webp'],
    ])('is null for %s', (_, url) => expect(deemplesSlug(url)).toBeNull());
});

describe('bookUrl', () => {
    it.each([
        ['MY', 'https://site.example/my/course/palm-ridge'],
        ['TH', 'https://site.example/th-en/course/palm-ridge'],
        ['VN', 'https://site.example/vn-en/course/palm-ridge'],
        ['BRN', 'https://site.example/brn-en/course/palm-ridge'],
    ])("links a %s course's own page directly", (code, url) => {
        expect(bookUrl(SITE, code, 'palm-ridge')).toBe(url);
    });

    it("is the country's home page without a slug, and drops a trailing slash on the site", () => {
        expect(bookUrl('https://site.example/', 'TH', null)).toBe('https://site.example/th-en');
    });
});

describe('countryName', () => {
    it('goes by the code, which Deemples keeps reliably', () => {
        expect(countryName('ID', 'Bintan')).toBe('Indonesia');
        expect(countryName('BRN', null)).toBe('Brunei');
        expect(countryName('my', 'Malaysia')).toBe('Malaysia');
    });

    it("falls back to Deemples' own words for a code we do not know, else none", () => {
        expect(countryName('PH', 'Philippines')).toBe('Philippines');
        expect(countryName('PH', ' ')).toBeNull();
    });
});

describe('priceOf', () => {
    it.each([['230', 230], ['5,800', 5800], [223.5, 223.5], [' 2,200,000 ', 2200000]])('reads %j', (raw, n) => expect(priceOf(raw)).toBe(n));
    it.each([['', null], ['0', null], ['free', null], [null, null], [-5, null]])('is null for %j', (raw, n) => expect(priceOf(raw)).toBe(n));
});

describe('toPartnerCourse', () => {
    it('makes one of ours: published, bookable, booked on its own Deemples page', () => {
        expect(read(deemplesCourse())).toEqual({ ok: true, value: partnerCourse() });
    });

    it('uses the photo slug for the page and the Book link when it differs from the name', () => {
        const out = read(deemplesCourse({ image: [img('palm-ridge-golf-country-club')] }));
        expect(out.ok && out.value.slug).toBe('palm-ridge-golf-country-club');
        expect(out.ok && out.value.partner.bookUrl).toBe('https://site.example/my/course/palm-ridge-golf-country-club');
    });

    it("makes the slug from the name without a photo, and sends Book to the country's home page", () => {
        const out = read(deemplesCourse({ image: [], country_code: 'TH', currency: 'THB', course_time_zone: '+7' }));
        expect(out).toMatchObject({ ok: true, value: { slug: 'palm-ridge-golf-club', imageUrls: [], country: 'Thailand', timezone: 'Etc/GMT-7' } });
        expect(out.ok && out.value.partner.bookUrl).toBe('https://site.example/th-en');
    });

    it('shows an indoor venue with no city as an indoor venue in its country', () => {
        const out = read(deemplesCourse({ course_type: 'indoorGolf', city: null, location: null }));
        expect(out).toMatchObject({ ok: true, value: { venue: 'indoor', city: '', address: null, holes: null } });
    });

    it('keeps only https photos, and no price that is not one', () => {
        const out = read(deemplesCourse({ image: ['http://img.example/a.webp', img('palm-ridge-golf-club')], approximate_price: '0' }));
        expect(out).toMatchObject({ ok: true, value: { imageUrls: [img('palm-ridge-golf-club')], greenFeeFrom: null } });
    });

    it('drops a course whose clock it cannot read, and says why', () => {
        expect(read(deemplesCourse({ course_time_zone: '+5:30' }))).toEqual({
            ok: false, dropped: { id: 'c-1', name: 'Palm Ridge Golf Club', reason: 'unreadable_time_zone', detail: '+5:30' },
        });
    });

    it('drops a course in a country it cannot name', () => {
        expect(read(deemplesCourse({ country_code: 'PH', country: null }))).toMatchObject({ ok: false, dropped: { reason: 'no_country' } });
    });

    it('reads facilities sent as an empty list as none', () => {
        expect(read(deemplesCourse({ course_facilities: [] }))).toMatchObject({ ok: true, value: { amenities: [] } });
    });

    it("refuses to read a course without a currency (the client drops it as 'unreadable')", () => {
        expect(DeemplesCourse.safeParse(deemplesCourse({ currency: null })).success).toBe(false);
    });
});

describe('withUniqueSlugs', () => {
    it("keeps the slug for the first by Deemples' id and numbers the rest", () => {
        const out = withUniqueSlugs([
            partnerCourse({ id: 'deemples:b', slug: 'royal' }),
            partnerCourse({ id: 'deemples:a', slug: 'royal' }),
            partnerCourse({ id: 'deemples:c', slug: 'other' }),
        ]);
        expect(out.map((c) => [c.id, c.slug])).toEqual([['deemples:a', 'royal'], ['deemples:b', 'royal-2'], ['deemples:c', 'other']]);
    });
});

describe('toOpenDay', () => {
    it("reads a day and that day's price", () => {
        expect(toOpenDay(DeemplesOpenDay.parse({ date: '2026-12-24', price: '5,800', currency: 'THB', is_public_holiday: 0 })))
            .toEqual({ date: '2026-12-24', price: 5800 });
    });

    it('is null for a date that is not one', () => {
        expect(toOpenDay(DeemplesOpenDay.parse({ date: '2026-02-30', price: '1' }))).toBeNull();
    });
});

describe('toPartnerTeeTime', () => {
    const surcharges = [DeemplesOddPlayerSurcharge.parse(oddPlayerSurcharge())];
    const teeTime = (over: Record<string, unknown> = {}) => toPartnerTeeTime(DeemplesTeeTime.parse(deemplesTeeTime(over)), surcharges);

    it('reads its time, holes, spots, minimum, prices, add-ons, note and the odd-player surcharge for its holes', () => {
        expect(teeTime()).toEqual({
            ok: true,
            value: {
                id: '101', time: '08:50', holes: 18, spotsLeft: 4, minPlayers: 2,
                tiers: [{ label: 'Green Fee', amount: 230 }],
                addOns: [
                    { label: 'Buggy', payment: 'included', required: true, amount: 200, sharedBy: 2 },
                    { label: 'Insurance', payment: 'included', required: true, amount: 0, sharedBy: 1 },
                    { label: 'Caddy', payment: 'at_course', required: true, amount: 90, sharedBy: 2 },
                ],
                oddPlayerSurcharge: 100, note: 'Green fee, buggy and insurance included.',
            },
        });
    });

    it('has no surcharge for a hole count the course sets none for, and a minimum of one when none is said', () => {
        expect(teeTime({ no_of_holes: 9, min_number_players: null })).toMatchObject({ ok: true, value: { oddPlayerSurcharge: null, minPlayers: 1 } });
    });

    it('drops a tee time with no price', () => {
        expect(teeTime({ prices: [{ id: 1, key: 'green_fee', label: 'Green Fee', value: '0' }] }))
            .toEqual({ ok: false, dropped: { id: '101', name: '08:50', reason: 'no_price' } });
    });

    it('drops a tee time with a required add-on it cannot read, since its price would be wrong', () => {
        const addOn = { id: 9, name: 'Fee', icon: 'x', payment_method: 'by_magic', is_required: true, is_shared: false, shared_capacity: 1, price_per_unit: 10 };
        expect(teeTime({ add_ons: [addOn] })).toMatchObject({ ok: false, dropped: { reason: 'unreadable_add_on', detail: 'Fee: by_magic' } });
    });

    it('leaves out an optional add-on it cannot read: the golfer can add it on Deemples', () => {
        const addOn = { id: 9, name: 'Towel', icon: 'x', payment_method: 'by_magic', is_required: false, is_shared: false, shared_capacity: 1, price_per_unit: 10 };
        expect(teeTime({ add_ons: [addOn] })).toMatchObject({ ok: true, value: { addOns: [] } });
    });
});
