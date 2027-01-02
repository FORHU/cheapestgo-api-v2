import { Request, Response, NextFunction } from 'express';

/**
 * Whether our own golf courses can be booked on this deployment.
 *
 * The websites hide golf in production, but the API kept answering: on 2026-12-30 three golf
 * payments were opened on the live Stripe account, for a course from the seed data, by a caller
 * that never saw a page of ours. Hiding the page is not the same as closing the door.
 *
 * Unset means off in production and on everywhere else, as the app's own switches are.
 */
export function golfBookingEnabled(): boolean {
    const value = process.env.GOLF_BOOKING_ENABLED?.trim().toLowerCase();
    if (value === 'true') return true;
    if (value === 'false') return false;
    return process.env.DEPLOY_ENV !== 'production';
}

/**
 * Goes in front of the call that takes the spots and opens the payment, and only that one: a
 * customer with a booking can still read it and cancel it. Answered here rather than thrown, so
 * a refusal we chose is not counted as a payment failure.
 */
export function refuseGolfBooking(_req: Request, res: Response, next: NextFunction) {
    if (golfBookingEnabled()) return next();
    return res.status(403).json({
        error:   'GOLF_BOOKING_OFF',
        message: 'Booking golf is not available yet. Your card was not charged.',
    });
}
