import type { PartnerCourse, PartnerTeeTime } from '@/lib/golf/partner/types';

/**
 * Made-up answers in the shape Deemples' partner API gives (spec §4). Its guide is confidential, so
 * none of its examples are copied here, and no real answer is saved.
 */

export const img = (slug: string, n = 1) => `https://img.example/courses/${slug}-170000000${n}.webp`;

export const deemplesCourse = (over: Record<string, unknown> = {}) => ({
    id: 'c-1', name: 'Palm Ridge Golf Club', location: '1 Fairway Road, Kuala Lumpur', long: '101.68', lat: '3.05',
    postcode: '57000', city: 'Kuala Lumpur', country: 'Malaysia', country_code: 'MY', currency: 'MYR',
    approximate_price: '230', course_time_zone: '+8', course_type: 'standard', course_rating: '4.00',
    course_rating_count: 12, website: 'https://palm-ridge.example', phone_number_1: '+60 3-0000 0000',
    image: [img('palm-ridge-golf-club', 1), img('palm-ridge-golf-club', 2)],
    course_facilities: {
        caddies: { label: 'Caddies', value: true },
        buggies: { label: 'Buggies', value: true },
        lockers: { label: 'Lockers', value: true },
        night_golf: { label: 'Night Golf', value: false },
    },
    ...over,
});

export const deemplesTeeTime = (over: Record<string, unknown> = {}) => ({
    id: 101, title: 'Morning', date: '2026-12-24', time: '08:50:00', no_of_holes: 18, total_capacity: 4,
    available_pax: 4, min_number_players: 2, is_public_holiday: false,
    note: 'Green fee, buggy and insurance included.',
    prices: [{ id: 1, key: 'green_fee', label: 'Green Fee', value: 230 }],
    add_ons: [
        { id: 1, name: 'Buggy', icon: 'golf_cart', payment_method: 'included_in_price', is_required: true, is_shared: true, shared_capacity: 2, price_per_unit: 200 },
        { id: 2, name: 'Insurance', icon: 'insurance', payment_method: 'included_in_price', is_required: true, is_shared: false, shared_capacity: 1, price_per_unit: 0 },
        { id: 3, name: 'Caddy', icon: 'caddy', payment_method: 'at_the_counter', is_required: true, is_shared: true, shared_capacity: 2, price_per_unit: 90 },
    ],
    ...over,
});

export const oddPlayerSurcharge = (over: Record<string, unknown> = {}) => ({
    no_of_holes: 18, amount_per_odd_player: 100, components: [{ course_add_on_id: 1, name: 'Buggy', contribution: 100 }], ...over,
});

/** A partner course as normalize.ts makes one, for the services' tests. */
export const partnerCourse = (over: Partial<PartnerCourse> = {}): PartnerCourse => ({
    id: 'deemples:c-1', slug: 'palm-ridge-golf-club', name: 'Palm Ridge Golf Club', country: 'Malaysia',
    city: 'Kuala Lumpur', address: '1 Fairway Road, Kuala Lumpur', description: '', holes: null, par: null,
    greenFeeFrom: 230, currency: 'MYR', imageUrls: [img('palm-ridge-golf-club', 1), img('palm-ridge-golf-club', 2)],
    amenities: ['caddie', 'cart'], status: 'published', createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z', timezone: 'Etc/GMT-8', bookingWindowDays: 60, freeCancelHours: 0,
    scheduleCount: 0, bookable: true, venue: 'course',
    partner: { id: 'deemples', name: 'Deemples', bookUrl: 'https://site.example/my/course/palm-ridge-golf-club' },
    ...over,
});

/** A tee time as normalize.ts makes one: 230 a player, a cart for two in the price, a caddie paid at the course. */
export const partnerTeeTime = (over: Partial<PartnerTeeTime> = {}): PartnerTeeTime => ({
    id: '101', time: '08:50', holes: 18, spotsLeft: 4, minPlayers: 2,
    tiers: [{ label: 'Green Fee', amount: 230 }],
    addOns: [
        { label: 'Buggy', payment: 'included', required: true, amount: 200, sharedBy: 2 },
        { label: 'Insurance', payment: 'included', required: true, amount: 0, sharedBy: 1 },
        { label: 'Caddy', payment: 'at_course', required: true, amount: 90, sharedBy: 2 },
    ],
    oddPlayerSurcharge: 100, note: 'Green fee, buggy and insurance included.',
    ...over,
});
