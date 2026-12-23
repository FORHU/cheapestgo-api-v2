import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hotelEarnings, readHotelEarnings } from '@/services/hotelEarnings.service';

const db = vi.hoisted(() => vi.fn());
const retrieve = vi.hoisted(() => vi.fn());
vi.mock('@/lib/prisma', () => ({ prisma: { bookings: { findUnique: db } } }));
vi.mock('@/lib/stripe', () => ({ getStripe: () => ({ paymentIntents: { retrieve } }) }));
vi.mock('@/lib/hotels/quoteReference', () => ({ hotelPricingBrand: () => 'CheapestGo' }));

const recorded = {
    originalPrice: 200, markupAmount: 16, supplierCurrency: 'USD',
    stripeFee: 5.02, stripeFeeCurrency: 'USD', stripeNet: 210.98,
};

describe('hotel booking earnings', () => {
    beforeEach(() => vi.resetAllMocks());

    it('uses actual hotel cost and settlement even when the hotel booked above the quoted base', () => {
        const f = hotelEarnings(216, 'USD', 212, recorded);
        expect(f.beforeMarkup?.amount).toBe(200);
        expect(f.markup?.amount).toBe(16);
        expect(f.stripeFee?.amount).toBe(5.02);
        expect(f.income).toEqual({ amount: -1.02, currency: 'USD' });
        expect(f.converted).toBe(false);
    });

    it('keeps zero markup and zero Stripe fees distinct from unrecorded amounts', () => {
        const f = hotelEarnings(100, 'PHP', 100, { supplierCurrency: 'PHP', markupAmount: 0,
            stripeFee: 0, stripeFeeCurrency: 'PHP', stripeNet: 100 });
        expect([f.beforeMarkup?.amount, f.markup?.amount, f.stripeFee?.amount, f.income?.amount]).toEqual([100, 0, 0, 0]);
        expect(hotelEarnings(100, 'PHP', 100, {}).income).toBeNull();
    });

    it('does not subtract a PHP bill from USD proceeds without recorded FX', () => {
        const data = { supplierCurrency: 'PHP', stripeFee: 9.38, stripeNet: 303.81, stripeFeeCurrency: 'USD' };
        const f = hotelEarnings(313.19, 'USD', 20014, data);
        expect(f.supplierCost).toEqual({ amount: 20014, currency: 'PHP' });
        expect(f.stripeNet).toEqual({ amount: 303.81, currency: 'USD' });
        expect(f.income).toBeNull();
        expect(f.markup).toBeNull();
        const withFx = hotelEarnings(313.19, 'USD', 20014, { ...data, supplierCostAtCheckoutFx: 312.08 });
        expect(withFx.income?.amount).toBe(-8.27);
        expect(withFx.converted).toBe(true);
    });

    it('uses settlement units and the recorded Stripe rate when charge and settlement currencies differ', () => {
        const f = hotelEarnings(216, 'USD', 200, { ...recorded, stripeFeeCurrency: 'KRW', stripeNet: 273020,
            stripeFxRate: 1300, stripeFee: 7780 });
        expect(f.income).toEqual({ amount: 13020, currency: 'KRW' });
        expect(f.converted).toBe(true);
    });

    it('reads a delayed Stripe settlement on demand for a legacy booking without modifying it', async () => {
        db.mockResolvedValue({ booking_id: 'CG-LEGACY', source_brand: 'CheapestGo', currency: 'USD', total_price: 315,
            supplier_cost: 20014, provider_metadata: JSON.stringify({supplierCurrency: 'PHP'}), payment_intent_id: 'pi_test' });
        retrieve.mockResolvedValue({ status: 'succeeded', currency: 'usd', amount_received: 31319,
            metadata: { originalPrice: '300', markupAmount: '13.19' },
            latest_charge: { currency: 'usd', balance_transaction: { amount: 31319, currency: 'usd', fee: 938, net: 30381 } } });
        const f = await readHotelEarnings('booking', 'CheapestGo');
        expect(f.travelerPaid?.amount).toBe(313.19);
        expect(f.stripeFee?.amount).toBe(9.38);
        expect(f.stripeNet?.amount).toBe(303.81);
        expect(f.income).toBeNull();
        expect(f.beforeMarkup?.amount).toBe(300);
    });

    it('preserves shared records without querying the wrong brand’s Stripe account', async () => {
        db.mockResolvedValue({ source_brand: 'AirangGo', currency: 'KRW', total_price: 20000,
            supplier_cost: null, payment_intent_id: 'pi_other', provider_metadata: {} });
        await expect(readHotelEarnings('booking', 'CheapestGo')).rejects.toMatchObject({ statusCode: 404 });
        expect((await readHotelEarnings('booking', 'All')).travelerPaid?.amount).toBe(20000);
        expect(retrieve).not.toHaveBeenCalled();
    });
});
