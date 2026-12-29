import { dayOfWeek } from '@/lib/golf/time';
import { toPartnerCourse, withUniqueSlugs, type DeemplesCourse } from '@/lib/golf/partner/normalize';
import type {
    DroppedItem, GolfPartnerProvider, PartnerAddOn, PartnerCourse, PartnerDay, PartnerOpenDay, PartnerTeeTime, PartnerTier,
} from '@/lib/golf/partner/types';

/**
 * Made-up partner courses for local work and QA (GOLF_PARTNER=mock), so the golf pages can be worked
 * on without Deemples' keys. Calls no one; the same day always has the same tee times; read through
 * the same mapping as Deemples' own (normalize.ts), so the pages see what they would see.
 *
 *   Palm Ridge Golf Club (Kuala Lumpur)  two players at least; a cart for two in the price, an odd
 *                                        player's surcharge, and a caddie paid at the course
 *   River Hills Country Club (Bangkok)   cart and caddie paid online; residents and visitors priced apart
 *   Lotus Bay Golf Resort (Johor Bahru)  its tee times always fail, so the error state can be seen
 *   Swing Lab Indoor Golf                simulator bays, no city
 *
 * Closed on Mondays. No photos, so Book goes to the country's home page on DEEMPLES_SITE_URL.
 */
interface Made {
    raw:                DeemplesCourse;
    tiers:              PartnerTier[];
    addOns:             PartnerAddOn[];
    holes:              number;
    minPlayers:         number;
    oddPlayerSurcharge: number | null;
    note:               string | null;
    fails?:             boolean;
}

const course = (id: string, name: string, code: string, city: string | null, currency: string, from: number, type = 'standard'): DeemplesCourse => ({
    id, name, city, country: null, country_code: code, currency,
    location: city ? `1 Fairway Road, ${city}` : null,
    approximate_price: String(from),
    course_time_zone: code === 'TH' ? '+7' : '+8',
    course_type: type,
    image: [],
    course_facilities: { caddies: { value: type === 'standard' }, buggies: { value: type === 'standard' }, driving_range: { value: true } },
});

const MADE: Made[] = [
    {
        raw: course('mock-palm-ridge', 'Palm Ridge Golf Club', 'MY', 'Kuala Lumpur', 'MYR', 230),
        tiers: [{ label: 'Green Fee', amount: 230 }],
        addOns: [
            { label: 'Buggy', payment: 'included', required: true, amount: 200, sharedBy: 2 },
            { label: 'Caddy', payment: 'at_course', required: true, amount: 90, sharedBy: 2 },
        ],
        holes: 18, minPlayers: 2, oddPlayerSurcharge: 100,
        note: 'Green fee, buggy and insurance included.\nOne caddy per buggy, paid at the course.',
    },
    {
        // Listed from its cheapest player (a resident, cart and caddie included), as Deemples lists a course.
        raw: course('mock-river-hills', 'River Hills Country Club', 'TH', 'Bangkok', 'THB', 4050),
        tiers: [{ label: 'Resident', amount: 3000 }, { label: 'Visitor', amount: 3400 }],
        addOns: [
            { label: 'Golf Cart', payment: 'online', required: true, amount: 700, sharedBy: 1 },
            { label: 'Caddy', payment: 'online', required: true, amount: 350, sharedBy: 1 },
        ],
        holes: 18, minPlayers: 1, oddPlayerSurcharge: null, note: null,
    },
    {
        raw: course('mock-lotus-bay', 'Lotus Bay Golf Resort', 'MY', 'Johor Bahru', 'MYR', 180),
        tiers: [{ label: 'Green Fee', amount: 180 }], addOns: [],
        holes: 18, minPlayers: 1, oddPlayerSurcharge: null, note: null, fails: true,
    },
    {
        raw: course('mock-swing-lab', 'Swing Lab Indoor Golf', 'MY', null, 'MYR', 40, 'indoorGolf'),
        tiers: [{ label: 'Bay Rental', amount: 40 }], addOns: [],
        holes: 0, minPlayers: 1, oddPlayerSurcharge: null, note: 'No limit on players per bay.',
    },
];

const TIMES = ['07:00', '07:30', '08:00', '08:30', '09:00', '13:00', '13:30'];
const find = (courseId: string) => MADE.find((m) => m.raw.id === courseId);
const MONDAY = 1;

export class MockGolfPartner implements GolfPartnerProvider {
    readonly partner = 'deemples' as const;
    readonly mode = 'mock' as const;

    constructor(readonly siteUrl: string) {}

    async courses(_signal?: AbortSignal): Promise<{ courses: PartnerCourse[]; dropped: DroppedItem[] }> {
        const fetchedAt = new Date().toISOString();
        const courses = MADE.flatMap(({ raw }) => {
            const read = toPartnerCourse(raw, this.siteUrl, fetchedAt);
            return read.ok ? [read.value] : [];
        });
        return { courses: withUniqueSlugs(courses), dropped: [] };
    }

    async openDays(courseId: string, month: string, _signal?: AbortSignal): Promise<PartnerOpenDay[]> {
        const made = find(courseId);
        if (!made) return [];
        const [y, m] = month.split('-').map(Number);
        const length = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const online = made.addOns.filter((a) => a.required && a.payment === 'online').reduce((sum, a) => sum + a.amount / a.sharedBy, 0);
        const price = Math.max(...made.tiers.map((t) => t.amount)) + online;
        return Array.from({ length }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`)
            .filter((date) => dayOfWeek(date) !== MONDAY)
            .map((date) => ({ date, price }));
    }

    async day(courseId: string, date: string, _signal?: AbortSignal): Promise<{ day: PartnerDay; dropped: DroppedItem[] }> {
        const made = find(courseId);
        if (made?.fails) throw new Error(`Mock: ${made.raw.name} is made to fail`);
        if (!made || dayOfWeek(date) === MONDAY) return { day: { currency: made?.raw.currency ?? 'MYR', teeTimes: [] }, dropped: [] };
        const teeTimes: PartnerTeeTime[] = TIMES.map((time, i) => ({
            id: `${made.raw.id}-${date}-${time.replace(':', '')}`,
            time,
            holes: made.holes,
            spotsLeft: 4 - (i % 3),
            minPlayers: made.minPlayers,
            tiers: made.tiers,
            addOns: made.addOns,
            oddPlayerSurcharge: made.oddPlayerSurcharge,
            note: made.note,
        }));
        return { day: { currency: made.raw.currency, teeTimes }, dropped: [] };
    }
}
