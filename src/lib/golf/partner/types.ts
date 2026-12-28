import type { GolfCourse } from '@/repositories/golf.repository';

/**
 * A partner's golf courses (CONTEXT.md, "Partner Course"; ADR-0007): theirs to sell, ours to show.
 * Nothing here is Deemples' own shape: normalize.ts reads that and answers in these.
 */

/** Who sells a partner's course, and the page it is booked on. */
export interface CoursePartner {
    id:      'deemples';
    name:    string;
    /** The course's page on the partner's site, without our tags: app-v2's redirect page adds them. */
    bookUrl: string;
}

/** A golf course, or a building of simulator bays. */
export type CourseVenue = 'course' | 'indoor';

/** A course as the storefront answers it: one of ours, or a partner's. */
export type StorefrontCourse = Omit<GolfCourse, 'holes'> & {
    /** Null when a partner does not say; ours always have a number. */
    holes:   number | null;
    venue:   CourseVenue;
    /** Null for our own courses. */
    partner: CoursePartner | null;
};

/**
 * A partner's course: always published and bookable, on the partner's site, and always on a known
 * clock (normalize.ts drops one whose offset it cannot read). Its id is `deemples:<theirs>`.
 */
export type PartnerCourse = StorefrontCourse & { partner: CoursePartner; timezone: string };

export const PARTNER_ID_PREFIX = 'deemples:';

/** The partner's own id for one of its courses. */
export const partnerCourseId = (course: Pick<PartnerCourse, 'id'>): string => course.id.slice(PARTNER_ID_PREFIX.length);

/** A day the partner has tee times, and its price per player that day, in the course's currency. */
export interface PartnerOpenDay {
    date:  string;
    price: number | null;
}

/** Something sold with a tee time: a cart, a caddie, insurance. */
export interface PartnerAddOn {
    label:    string;
    /** `included` in the tier's price; `online`, paid with the tee time; `at_course`, paid there on the day. */
    payment:  'included' | 'online' | 'at_course';
    required: boolean;
    /** For one of it, in the course's currency. */
    amount:   number;
    /** Players one of it serves: 2 for a cart shared by two, 1 when each has their own. */
    sharedBy: number;
}

/** One of a tee time's prices per player: "Green Fee", or residents' and visitors' apart. */
export interface PartnerTier {
    label:  string;
    amount: number;
}

/** One tee time on the partner's sheet, priced in the course's currency. */
export interface PartnerTeeTime {
    id:         string;
    /** "07:30" on the course's clock. */
    time:       string;
    /** 0 for a simulator bay. */
    holes:      number;
    spotsLeft:  number;
    minPlayers: number;
    tiers:      PartnerTier[];
    addOns:     PartnerAddOn[];
    /** What an odd-sized party pays on top, for the player alone on a shared cart; null when nothing. */
    oddPlayerSurcharge: number | null;
    note:       string | null;
}

/** A course's tee times on one day. */
export interface PartnerDay {
    currency: string;
    teeTimes: PartnerTeeTime[];
}

/** Something the partner sent that we could not use, and why: logged, never shown. */
export interface DroppedItem {
    id:      string | null;
    name:    string | null;
    reason:  string;
    detail?: string;
}

/** Where partner courses come from: Deemples, or the made-up one (provider.ts picks). */
export interface GolfPartnerProvider {
    readonly partner: 'deemples';
    readonly mode:    'live' | 'mock';
    /** The site its Book links open. A kept copy of the list made for another site is not used. */
    readonly siteUrl: string;
    courses(signal: AbortSignal): Promise<{ courses: PartnerCourse[]; dropped: DroppedItem[] }>;
    /** `courseId` is the partner's own; `month` is "2027-01". */
    openDays(courseId: string, month: string, signal: AbortSignal): Promise<PartnerOpenDay[]>;
    day(courseId: string, date: string, signal: AbortSignal): Promise<{ day: PartnerDay; dropped: DroppedItem[] }>;
}

/** A partner's tee times could not be had: the course page offers Retry, and Book on the partner's site. */
export class PartnerUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'PartnerUnavailableError';
    }
}
