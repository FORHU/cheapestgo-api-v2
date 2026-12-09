import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Stripe adapter behind golf holds, which the service tests replace with a fake and so
 * never exercise. The condition under test is the one that cost CG-J4013H 27 days on sale:
 * a production hold carrying a *sandbox* payment intent.
 *
 * `retrieve` threw, the sweep caught it, counted a failure and left the booking `held` — and
 * five minutes later did the same again. Nothing about that resolves with time, so the tee
 * time was off sale permanently and the failure count looked like a transient Stripe wobble.
 */
const paymentIntents = vi.hoisted(() => ({
    retrieve: vi.fn(),
    cancel:   vi.fn(),
    create:   vi.fn(),
    capture:  vi.fn(),
}));
vi.mock('@/lib/stripe', () => ({ stripe: { paymentIntents, refunds: { create: vi.fn() } } }));
vi.mock('@/lib/refundLog', () => ({
    openRefund: vi.fn(), closeRefund: vi.fn(), recordRefund: vi.fn(),
}));
vi.mock('@/lib/golf/teamAlerts', () => ({ golfTeamAlerts: {} }));
vi.mock('@/lib/golf/emails', () => ({ sendGolfBookingEmail: vi.fn(async () => undefined) }));

import { stripePayments, INTENT_MISSING } from '@/services/golfBookings.service';

/** Stripe's shape for "this account has no such object". */
const missing = () => Object.assign(new Error('No such payment_intent: pi_x'), {
    code: 'resource_missing', statusCode: 404,
});

/** Anything else — a real failure, which must not be mistaken for an absent intent. */
const down = () => Object.assign(new Error('Stripe is unreachable'), { statusCode: 503 });

beforeEach(() => vi.clearAllMocks());

describe('an intent this Stripe account does not have', () => {
    it('is a status, not a throw — the throw is what the sweep kept catching', async () => {
        paymentIntents.retrieve.mockRejectedValueOnce(missing());
        await expect(stripePayments.retrieve('pi_3Uaqf5CJsDyAXJ3J1NLqy2tM'))
            .resolves.toEqual({ status: INTENT_MISSING, clientSecret: null });
    });

    it('releases as released, because there is nothing holding money to release', async () => {
        paymentIntents.cancel.mockRejectedValueOnce(missing());
        await expect(stripePayments.release('pi_gone')).resolves.toBe('released');
        // The whole point: no second call to decide what happened. A missing intent is settled.
        expect(paymentIntents.retrieve).not.toHaveBeenCalled();
    });

    it('carries no client secret, so a hold is re-priced instead of resumed', async () => {
        paymentIntents.retrieve.mockRejectedValueOnce(missing());
        const intent = await stripePayments.retrieve('pi_gone');
        expect(intent.clientSecret).toBeNull();
        expect(intent.status).not.toBe('requires_capture');
    });
});

describe('a real Stripe failure is still a failure', () => {
    it('is re-thrown by retrieve rather than reported as missing', async () => {
        paymentIntents.retrieve.mockRejectedValueOnce(down());
        await expect(stripePayments.retrieve('pi_live')).rejects.toThrow('Stripe is unreachable');
    });

    it('leaves release to the status it can read, and fails when it can read none', async () => {
        paymentIntents.cancel.mockRejectedValueOnce(down());
        paymentIntents.retrieve.mockRejectedValueOnce(down());
        await expect(stripePayments.release('pi_live')).resolves.toBe('failed');
    });

    it('still reports a captured payment as captured, not as released', async () => {
        paymentIntents.cancel.mockRejectedValueOnce(down());
        paymentIntents.retrieve.mockResolvedValueOnce({ status: 'succeeded', client_secret: null });
        await expect(stripePayments.release('pi_paid')).resolves.toBe('captured');
    });
});

describe('an intent that is there answers unchanged', () => {
    it('passes the status and secret straight through', async () => {
        paymentIntents.retrieve.mockResolvedValueOnce({ status: 'requires_capture', client_secret: 'cs_1' });
        await expect(stripePayments.retrieve('pi_ok'))
            .resolves.toEqual({ status: 'requires_capture', clientSecret: 'cs_1' });
    });
});
