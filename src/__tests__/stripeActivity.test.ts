import { beforeEach, expect, it, vi } from 'vitest';
import { stripeActivity } from '@/services/stripeActivity.service';
const sdk = vi.hoisted(() => ({ intents: vi.fn(), charges: vi.fn(), disputes: vi.fn(), links: vi.fn() }));
vi.mock('@/lib/stripe', () => ({
    getStripe: () => ({
        paymentIntents: { list: sdk.intents },
        charges: { list: sdk.charges },
        disputes: { list: sdk.disputes },
    }),
}));
vi.mock('@/repositories/payments.repository', () => ({ bookingsForIntents: sdk.links }));
beforeEach(() => {
    vi.resetAllMocks();
    sdk.links.mockResolvedValue([]);
});
const charge = {
    id: 'ch_1',
    payment_intent: 'pi_1',
    status: 'succeeded',
    amount: 1250,
    amount_captured: 400,
    currency: 'usd',
    created: 10,
    livemode: false,
};
it('scans older charges for a match and retains a partially captured charge with no booking', async () => {
    sdk.charges
        .mockResolvedValueOnce({ data: [{ ...charge, id: 'ch_new', status: 'failed' }], has_more: true })
        .mockResolvedValueOnce({ data: [charge], has_more: false });
    const result = await stripeActivity({
        kind: 'charges',
        status: 'succeeded',
        amount: '12.50',
        from: '2026-01-01T00:00:00Z',
    });
    expect(sdk.charges.mock.calls[1][0]).toMatchObject({ starting_after: 'ch_new', created: { gte: 1767225600 } });
    expect(result).toMatchObject({
        items: [{ id: 'ch_1', intent: 'pi_1', captured: '4.00', bookings: [] }],
        next: null,
    });
});
it('resumes after the last displayed intent even in the middle of a Stripe page', async () => {
    sdk.intents.mockResolvedValue({
        data: Array.from({ length: 26 }, (_, i) => ({
            ...charge,
            id: `pi_${i}`,
            currency: 'jpy',
            amount_capturable: 1250,
            amount_received: 0,
        })),
        has_more: false,
    });
    const result = await stripeActivity({ kind: 'intents' });
    expect(result.next).toBe('pi_24');
    expect(result.items).toHaveLength(25);
    expect(result.items[0].capturable).toBe('1250');
});
it('resolves a disputed payment to the exact booking', async () => {
    sdk.disputes.mockResolvedValue({ data: [{ ...charge, id: 'dp_1', status: 'needs_response' }], has_more: false });
    sdk.links.mockResolvedValue([{ intent: 'pi_1', id: 'b', reference: 'CG-1' }]);
    expect((await stripeActivity({ kind: 'disputes' })).items[0]).toMatchObject({
        id: 'dp_1',
        bookings: [{ id: 'b', reference: 'CG-1' }],
    });
});
