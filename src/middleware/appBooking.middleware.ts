import { Request, Response, NextFunction } from 'express';

/**
 * Whether the mobile app may start a booking.
 *
 * The app and the storefronts share this API, and FLIGHT_BOOKING_ENABLED and
 * HOTEL_BOOKING_ENABLED act where the supplier is called, so they cannot tell the two apart:
 * switching a brand's website on would open the app with it. This is the app's own switch, one
 * per product.
 */
const SETTINGS = {
    flight: 'APP_FLIGHT_BOOKING_ENABLED',
    hotel:  'APP_HOTEL_BOOKING_ENABLED',
} as const;

export type AppBookingProduct = keyof typeof SETTINGS;

/**
 * Unset means off in production and on everywhere else, so a live app sells nothing until
 * somebody decides it should, and the app's checkout can still be tried on the dev host.
 */
export function appBookingEnabled(product: AppBookingProduct): boolean {
    const value = process.env[SETTINGS[product]]?.trim().toLowerCase();
    if (value === 'true') return true;
    if (value === 'false') return false;
    return process.env.DEPLOY_ENV !== 'production';
}

/**
 * Every released version of the app labels every call with X-Requested-By; the storefronts send
 * neither header. This keeps an honest app from selling. It is not a security boundary: a caller
 * that hides the header is an ordinary signed-in customer, paying the ordinary price.
 */
export function isAppRequest(req: Request): boolean {
    return req.get('X-Requested-By') === 'cheapestgo-client' || !!req.get('X-Mobile-Api-Key');
}

/**
 * Goes in front of the call that opens the payment, never the one that completes it. Refused
 * here, no session is written and no card is held, so there is nothing for the Stripe webhook to
 * finish. Refusing `confirm` instead would leave a held card behind.
 *
 * Answered here rather than thrown: errorMiddleware counts any AppError on these two routes as a
 * payment failure, and a refusal we chose is not an incident. 403 with a message is what the
 * released app shows as written; a 401 would send the traveller to sign in again.
 */
export const refuseAppBooking = (product: AppBookingProduct) =>
    (req: Request, res: Response, next: NextFunction) => {
        if (!isAppRequest(req) || appBookingEnabled(product)) return next();
        return res.status(403).json({
            error:   'APP_BOOKING_OFF',
            message: `Booking ${product}s in the app is not available yet. Please book on our website. Your card was not charged.`,
        });
    };
