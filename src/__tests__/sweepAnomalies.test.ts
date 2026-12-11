/**
 * What the sweep does with a payment it cannot settle.
 *
 * Two failures found on the sweep's first day in production, 2026-12-10:
 *
 *  - CG-QEHZ8V had sat PAYMENT_PENDING since 12 November holding a *sandbox* payment intent
 *    (`pi_…CJsDyAXJ3J…`). The live key cannot see it and never will, so every run reported
 *    "could not release the authorisation" for a hold that does not exist. Left alone that is
 *    144 false warnings a day, which is how a monitor teaches people to ignore it.
 *  - Genuine anomalies went to a `console.warn` and nowhere else, while the crontab sends the
 *    response body to /dev/null. "payment was captured but the supplier was never asked" —
 *    money taken for a room nobody booked — reached no one at all.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('@/config', () => ({ config: { STRIPE_SECRET_KEY: 'sk_test', SITE_URL: 'https://cheapestgo.com' } }));
vi.mock('@/lib/stripe', () => ({
    stripe: { paymentIntents: { retrieve: vi.fn(), cancel: vi.fn() } },
}));
vi.mock('@/lib/prisma', () => ({ prisma: {} }));

import { stripe } from '@/lib/stripe';
import { HotelBookingLifecycleService } from '@/services/hotelBookingLifecycle.service';

describe('releasing an authorisation the sweep cannot see', () => {
    let svc: HotelBookingLifecycleService;

    beforeEach(() => {
        vi.clearAllMocks();
        svc = new HotelBookingLifecycleService();
    });

    it('calls an intent this account never had "unknown", not a failed release', async () => {
        // What Stripe answers for a sandbox intent queried with a live key.
        vi.mocked(stripe.paymentIntents.retrieve).mockRejectedValue(
            Object.assign(new Error('No such payment_intent'), { code: 'resource_missing', statusCode: 404 }),
        );

        await expect(svc.voidAuthorisation('pi_3UaqYECJsDyAXJ3J0nERDBTJ')).resolves.toBe('unknown');
    });

    it('still calls a real Stripe outage a failure', async () => {
        vi.mocked(stripe.paymentIntents.retrieve).mockRejectedValue(
            Object.assign(new Error('connection reset'), { code: 'api_connection_error' }),
        );

        // A reachable-but-broken Stripe must not be read as "there is nothing to release":
        // that would expire a booking whose authorisation is still live on someone's card.
        await expect(svc.voidAuthorisation('pi_live_1')).resolves.toBe('failed');
    });

    it('reports a captured payment rather than unwinding it', async () => {
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'succeeded' } as never);

        await expect(svc.voidAuthorisation('pi_live_2')).resolves.toBe('captured');
        expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    });

    it('leaves an already-cancelled authorisation alone', async () => {
        vi.mocked(stripe.paymentIntents.retrieve).mockResolvedValue({ status: 'canceled' } as never);

        await expect(svc.voidAuthorisation('pi_live_3')).resolves.toBe('already_void');
        expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    });
});
