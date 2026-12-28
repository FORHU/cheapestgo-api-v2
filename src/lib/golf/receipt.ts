import type { GolfBooking } from '@/repositories/golfBookings.repository';

/**
 * Whether a golf booking has a receipt yet, and what it may say (CONTEXT.md, "Golf Booking").
 *
 * A golf card is only authorised at checkout and charged when the team confirms with the course.
 * Until then nothing has been paid, so a held, requested, expired or declined booking has no receipt:
 * a document that reads as proof of payment for a hold would be a false record. A confirmed booking
 * was charged; a cancelled one with money returned was charged and refunded. A request cancelled
 * before it was confirmed was never charged, so it has none either.
 */
export type GolfReceiptState = 'paid' | 'refunded';

export function golfReceiptState(b: Pick<GolfBooking, 'status' | 'refundAmount'>): GolfReceiptState | null {
    if (b.status === 'confirmed') return 'paid';
    if (b.status === 'cancelled' && b.refundAmount > 0) return 'refunded';
    return null;
}

/** "Phuket time": the clock a tee time is played on, named so nobody reads it as their own. */
export function courseClock(b: Pick<GolfBooking, 'course'>): string {
    return `${b.course.city} time`;
}
