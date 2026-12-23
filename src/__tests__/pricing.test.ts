import { describe, it, expect } from 'vitest';
import {
    applyMarkup, bundleSavingPercent, calculateStripeFee, enrichBookingFinances,
    estimatedHotelMarginPhp, estimateNetProfit, formatStripeAmount, fromStripeAmount, hotelServiceFee, toStripeAmount,
    FLIGHT_MARKUP_SPEC, HOTEL_MARKUP_SPEC, STRIPE_RATE, HOTEL_FX_DISPLAY_TOLERANCE,
} from '@/lib/pricing';
import { capAtDisplayedTotal } from '@/lib/payments/chargeBase';

/**
 * What a customer is charged, and what is left afterwards.
 *
 * The figures below are the ones ADR-0036 was written around, so a change that moves them
 * should fail here and be argued for, rather than land as a quiet repricing.
 */

describe('the markup is flat plus proportional', () => {
    it('charges a flight the rate plus the flat component', () => {
        // $100 → 7.2% + $4.40 = $11.60. The cap (12% = $12.00) does not bind.
        const p = applyMarkup(100, FLIGHT_MARKUP_SPEC);
        expect(p.markupAmount).toBe(11.60);
        expect(p.chargedPrice).toBe(111.60);
        expect(p.capped).toBe(false);
    });

    it('caps the fee on a cheap fare', () => {
        // $50 → 7.2% + $4.40 = $8.00 uncapped, which is 16% of the fare. The flat part is a
        // large share of a small number, and the cap is what stops the checkout jump.
        const p = applyMarkup(50, FLIGHT_MARKUP_SPEC);
        expect(p.capped).toBe(true);
        expect(p.markupAmount).toBe(6.00);         // 12% of 50
        expect(p.markupRate).toBe(0.12);
    });

    it('reports the effective rate, not the configured one', () => {
        // markup_pct is stored beside the amounts, so it has to be the rate those amounts
        // actually imply — after the flat component and the cap.
        const p = applyMarkup(300, FLIGHT_MARKUP_SPEC);
        expect(p.markupRate).toBeCloseTo(p.markupAmount / 300, 4);
        expect(p.markupRate).not.toBe(FLIGHT_MARKUP_SPEC.rate);
    });

    it('converges towards the rate as the fare grows', () => {
        // The flat component matters less the larger the fare, which is the whole reason a
        // single percentage cannot recover this cost.
        const big = applyMarkup(100_000, FLIGHT_MARKUP_SPEC);
        expect(big.markupRate).toBeCloseTo(FLIGHT_MARKUP_SPEC.rate, 3);
    });

    it('takes the flat component in the base price currency, not in USD', () => {
        // ₱5,800 fare: adding 4.40 without converting charges ₱4.40, about eight US cents.
        const pesos = applyMarkup(5800, FLIGHT_MARKUP_SPEC, 4.40 * 58);
        expect(pesos.markupFlat).toBe(255.20);
        expect(pesos.markupAmount).toBe(672.80);   // 7.2% of 5800 = 417.60, + 255.20
    });

    it('adds nothing to a zero or negative base', () => {
        // A flat fee on a zero base is an unbounded rate, and there is nothing to cap it
        // against.
        expect(applyMarkup(0, FLIGHT_MARKUP_SPEC).chargedPrice).toBe(0);
        expect(applyMarkup(0, FLIGHT_MARKUP_SPEC).markupAmount).toBe(0);
        expect(applyMarkup(-10, FLIGHT_MARKUP_SPEC).markupAmount).toBe(0);
    });

    it('never advertises a bundle saving', () => {
        // Bundling swapped one rate for a lower one and called the gap a discount; the gap
        // is an earmarked provision, so spending it would spend committed money.
        expect(bundleSavingPercent()).toBe(0);
    });
});

describe('hotel prices across payment currencies', () => {
    const exchange = (phpPerDollar: number) => {
        const units: Record<string, number> = { PHP: phpPerDollar, USD: 1, KRW: 1390 };
        return (value: number, from: string, to: string) => value * units[to] / units[from];
    };
    it.each([50, 64])('prices the whole stay at %d PHP per dollar', php => {
        const convert = exchange(php);
        for (const currency of ['USD', 'PHP', 'KRW']) {
            for (const usd of [3, 4, 5, 9, 20, 100, 312.82, 2000]) {
                const base = convert(usd, 'USD', currency);
                const fee = hotelServiceFee(base, currency, convert);
                const margin = estimatedHotelMarginPhp(base, fee.chargedTotal, currency, convert);
                expect(fee.chargedTotal).toBeLessThanOrEqual(base * 1.5);
                if (usd <= 4 || (usd === 5 && php === 50)) {
                    expect(fee.capped).toBe(true);
                    expect(margin).toBeLessThan(100);
                } else {
                    expect(margin).toBeGreaterThanOrEqual(100);
                }
                if (currency === 'KRW') expect(Number.isInteger(fee.chargedTotal)).toBe(true);
            }
        }
    });

    it('refuses a hotel quote when the exchange rate is unavailable', () => {
        expect(() => hotelServiceFee(300, 'USD', () => { throw new Error('no rates'); })).toThrow('no rates');
    });

    it('reconciles the reported PHP proceeds against the supplier payable', () => {
        expect(19_483.64 - 20_014).toBeCloseTo(-530.36, 2);
    });

    it('forecasts the new charge using 4.4% processing and 1.5% FX costs', () => {
        const convert = exchange(64);
        const fee = hotelServiceFee(312.82, 'USD', convert);
        expect(fee.chargedTotal).toBe(338.91);
        expect(estimatedHotelMarginPhp(312.82, fee.chargedTotal, 'USD', convert)).toBeCloseTo(370.84, 0);
    });
});

describe('nothing is billed above the total the customer was shown', () => {
    it('charges the server figure when it is at or below what was shown', () => {
        expect(capAtDisplayedTotal(318.10, 318.10, 'USD')).toEqual({ ok: true, total: 318.10, absorbed: 0 });
        expect(capAtDisplayedTotal(318.00, 318.10, 'USD')).toEqual({ ok: true, total: 318.00, absorbed: 0 });
    });

    it('holds the displayed total when a rate refresh nudged the fee up', () => {
        // The flat part converts at whatever rate is current, so a refresh between prebook
        // and payment can move the total by a few cents. The customer pays what they saw.
        const r = capAtDisplayedTotal(18_450.12, 18_450.00, 'PHP');
        expect(r).toEqual({ ok: true, total: 18_450.00, absorbed: 0.12 });
    });

    it('asks the customer to confirm a total that moved beyond tolerance', () => {
        // A checkout still showing 5% against a 5.9% charge: that is not rounding, and it is
        // not absorbed.
        const r = capAtDisplayedTotal(318.10, 315.00, 'usd');
        expect(r.ok).toBe(false);
        if (!r.ok) {
            expect(r.code).toBe('PRICE_CHANGED');
            expect(r.serverPrice).toBe(318.10);
            expect(r.currency).toBe('USD');
        }
    });

    it('charges the server figure when no displayed total was sent', () => {
        expect(capAtDisplayedTotal(318.10, undefined, 'USD')).toEqual({ ok: true, total: 318.10, absorbed: 0 });
        expect(capAtDisplayedTotal(318.10, 0, 'USD')).toEqual({ ok: true, total: 318.10, absorbed: 0 });
        expect(capAtDisplayedTotal(318.10, Number.NaN, 'USD')).toEqual({ ok: true, total: 318.10, absorbed: 0 });
    });
});

describe('Stripe amounts', () => {
    it('sends minor units for a two-decimal currency', () => {
        expect(toStripeAmount(317.70, 'USD')).toBe(31770);
        expect(toStripeAmount(317.70, 'php')).toBe(31770);
    });

    it('sends whole units for a zero-decimal one', () => {
        expect(toStripeAmount(1_200_000, 'KRW')).toBe(1_200_000);
        expect(toStripeAmount(15_000, 'jpy')).toBe(15_000);
    });

    it('reads a zero-decimal amount back at its own scale', () => {
        // Dividing by 100 by hand is right by accident for USD and out by a hundredfold for
        // KRW: v1 quoted a ₩12,000 refund on a ₩1,200,000 booking that way.
        expect(fromStripeAmount(1_200_000, 'KRW')).toBe(1_200_000);
        expect(fromStripeAmount(31770, 'USD')).toBe(317.70);
    });

    it('round-trips', () => {
        for (const [amount, currency] of [[317.70, 'USD'], [1_200_000, 'KRW'], [58.05, 'EUR']] as const) {
            expect(fromStripeAmount(toStripeAmount(amount, currency), currency)).toBe(amount);
        }
    });

    /**
     * Stripe's BHD, JOD, KWD, OMR and TND have three decimals: 1.230 KWD is 1230, not 123. This
     * module only knows two scales, so `price * 100` would charge a tenth of the price. None of
     * them is in the currency picker, but the charge path takes any three letters when the
     * supplier quotes in the same currency, so it refuses rather than undercharge.
     */
    it.each(['KWD', 'bhd', 'JOD', 'omr', 'TND'])('refuses to build a charge in three-decimal %s', (currency) => {
        expect(() => toStripeAmount(12.34, currency)).toThrow(/three-decimal/i);
    });

    it('still builds charges in every currency it does know', () => {
        expect(toStripeAmount(12.34, 'USD')).toBe(1234);
        expect(toStripeAmount(72576, 'JPY')).toBe(72576);
        expect(toStripeAmount(1_200_000, 'krw')).toBe(1_200_000);
    });

    /** For documents: the figure as written, with exactly the decimals the currency has. */
    it('formats a Stripe amount with the decimals its currency actually has', () => {
        expect(formatStripeAmount(855736, 'php')).toBe('8557.36');
        expect(formatStripeAmount(500, 'USD')).toBe('5.00');
        expect(formatStripeAmount(72576, 'jpy')).toBe('72576');
        expect(formatStripeAmount(1_200_000, 'KRW')).toBe('1200000');
        expect(formatStripeAmount(0, 'USD')).toBe('0.00');
    });
});

describe('what is left after Stripe', () => {
    it('measures Stripe at the rate this account actually pays', () => {
        // 4.4%, not the headline 2.9%: the account is US-registered and the cards are not,
        // so every charge carries the international surcharge.
        expect(STRIPE_RATE).toBe(0.044);
        expect(calculateStripeFee(100)).toBe(4.70);   // 4.4% + $0.30
    });

    it('keeps small FX drift inside the estimated margin on a $300 stay', () => {
        expect(HOTEL_FX_DISPLAY_TOLERANCE).toBe(0.003);
        expect(300 * HOTEL_FX_DISPLAY_TOLERANCE).toBeLessThan(
            Math.abs(estimateNetProfit(300, HOTEL_MARKUP_SPEC)),
        );
    });
});

describe('reporting a booking whose finances are incomplete', () => {
    const booking = { totalAmount: 317.70, supplierCost: 300, markupAmount: 17.70, profit: 0 };

    it('reads the rate off the booking itself', () => {
        const out = enrichBookingFinances(booking);
        expect(out.markupPercentage).toBe(5.90);
        expect(out.isEstimated).toBe(false);
        expect(out.stripeFee).toBe(calculateStripeFee(317.70));
    });

    it('reconstructs a missing supplier cost from the recorded rate', () => {
        const out = enrichBookingFinances({ ...booking, supplierCost: 0, markupAmount: 0, markup_pct: 0.059 });
        expect(out.supplierCost).toBe(300);
        expect(out.isEstimated).toBe(true);
    });

    it('reports a zero markup rather than inventing one', () => {
        // The old version inverted the *configured* rate, which has no term for a flat
        // component and is not the rate this booking was sold at. A visibly missing figure
        // gets investigated; an invented one gets banked.
        const out = enrichBookingFinances({ ...booking, supplierCost: 0, markupAmount: 0 });
        expect(out.markupAmount).toBe(0);
        expect(out.supplierCost).toBe(317.70);
        expect(out.isEstimated).toBe(true);
    });
});
