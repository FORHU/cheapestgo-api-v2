import { prisma } from '@/lib/prisma';
import { attributedBrand, type StaffBrand } from '@/lib/admin/staffBrand';
import { hotelPricingBrand } from '@/lib/hotels/quoteReference';
import { fromStripeAmount, roundToCurrency } from '@/lib/pricing';
import { getStripe } from '@/lib/stripe';
import { extractStripeFee, STRIPE_FEE_EXPAND } from '@/lib/payments/stripeFee';
import { AppError } from '@/middleware/error.middleware';

type Money = { amount: number; currency: string };
type Metadata = Record<string, unknown>;

function number(value: unknown): number | null {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}
function currency(value: unknown): string | null {
    return typeof value === 'string' && /^[a-z]{3}$/i.test(value) ? value.toUpperCase() : null;
}
function money(amount: number | null, unit: string | null): Money | null {
    return amount !== null && unit ? { amount: roundToCurrency(amount, unit), currency: unit } : null;
}
function metadata(value: unknown): Metadata {
    if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch { return {}; }
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Metadata : {};
}

export function hotelEarnings(charged: number, chargeUnit: string | null, cost: number | null, data: Metadata) {
    const charge = currency(chargeUnit);
    const settlement = currency(data.stripeFeeCurrency);
    const supplier = currency(data.supplierCurrency);
    const markup = number(data.markupAmount);
    const beforeMarkup = number(data.originalPrice) ?? (markup !== null ? charged - markup : null);
    const net = number(data.stripeNet);
    const fx = settlement === charge ? 1 : number(data.stripeFxRate);
    let comparableCost: number | null = null;
    let converted = false;
    if (cost !== null && cost > 0 && settlement) {
        if (supplier === settlement) {
            comparableCost = cost;
        } else if (charge && supplier && fx !== null && fx > 0) {
            const costInCharge = supplier === charge ? cost : number(data.supplierCostAtCheckoutFx);
            if (costInCharge !== null && costInCharge > 0) {
                comparableCost = costInCharge * fx;
                converted = true;
            }
        }
    }
    return {
        supplierCost: cost !== null && cost > 0 ? { amount: cost, currency: supplier } : null,
        beforeMarkup: money(beforeMarkup, charge), markup: money(markup, charge), travelerPaid: money(charged, charge),
        stripeFee: money(number(data.stripeFee), settlement), stripeNet: money(net, settlement),
        income: money(net !== null && comparableCost !== null ? net - comparableCost : null, settlement),
        converted,
    };
}

export async function readHotelEarnings(id: string, scope: StaffBrand) {
    const booking = await prisma.bookings.findUnique({ where: { id }, select: {
        booking_id: true, booking_reference: true, source_brand: true, currency: true, total_price: true,
        charged_price: true, supplier_cost: true, payment_intent_id: true, provider_metadata: true,
    } });
    const brand = booking && attributedBrand(booking.source_brand, booking.booking_reference || booking.booking_id);
    if (!booking || (scope !== 'All' && scope !== brand)) throw new AppError(404, 'Booking not found.', 'NOT_FOUND');
    const data = metadata(booking.provider_metadata);
    const unit = currency(booking.currency);
    let paid = Number(booking.charged_price ?? booking.total_price);
    // A balance transaction can arrive after capture. Read only this booking's payment
    // in its owning account; retain recorded figures if Stripe is temporarily unavailable.
    const missing = !currency(data.stripeFeeCurrency) || number(data.stripeNet) === null
        || number(data.stripeFee) === null || number(data.markupAmount) === null;
    if (missing && brand === hotelPricingBrand() && booking.payment_intent_id?.startsWith('pi_')) {
        try {
            const pi = await getStripe().paymentIntents.retrieve(booking.payment_intent_id, {
                expand: STRIPE_FEE_EXPAND,
            }, { timeout: 5000, maxNetworkRetries: 0 });
            if (pi.status === 'succeeded' && currency(pi.currency) === unit) {
                paid = fromStripeAmount(pi.amount_received, pi.currency);
                Object.assign(data, extractStripeFee(pi));
                data.markupAmount ??= number(pi.metadata?.markupAmount);
                data.originalPrice ??= number(pi.metadata?.originalPrice);
            }
        } catch { /* Staff can still review the saved booking when Stripe is unavailable. */ }
    }
    return hotelEarnings(paid, unit,
        booking.supplier_cost === null ? null : Number(booking.supplier_cost), data);
}
