import { hotelMarkupEnabled } from './markupPolicy';
import { hotelPricingBrand } from './quoteReference';
import { resolveMarkup } from '@/lib/markupRules';
import { hotelServiceFee } from '@/lib/pricing';
import { AppError } from '@/middleware/error.middleware';
import { ExchangeRateError, makeStrictConverter } from '@/lib/payments/convertStrict';
import { ExchangeRatesService } from '@/services/exchange-rates.service';

export async function hotelDisplayPrices(chargeCurrency?: string) {
    const [rates, enabled, { spec }] = await Promise.all([new ExchangeRatesService().getLiveRates(), hotelMarkupEnabled(),
        resolveMarkup({ product: 'hotel', brand: hotelPricingBrand() })]);
    const convert = makeStrictConverter(rates);
    return (stayTotal: number, supplierCurrency: string, nights: number) => {
        const currency = (chargeCurrency || supplierCurrency).toUpperCase();
        try {
            const base = round2(convert(stayTotal, supplierCurrency, currency));
            const { chargedTotal } = hotelServiceFee(base, currency, convert, enabled, spec);
            return { total: chargedTotal, nightly: chargedTotal / nights, currency };
        } catch (err) {
            if (!(err instanceof ExchangeRateError)) throw err;
            throw new AppError(503, 'Exchange rates are unavailable. Please try again shortly.', 'FX_UNAVAILABLE');
        }
    };
}

/**
 * The whole-stay price of a listing, alongside the nightly rate it advertises.
 *
 * A search card says "per night", so `price` is the Nightly Rate; a checkout bills the stay.
 * Both have always been derivable and neither was stated — the browser multiplied the card
 * back up by the nights, which is how a stay total ended up billed nights-times-over once
 * before (see `getProperty`). ADR-0020 says api-v2 emits both. This is the second.
 *
 * Added at the response boundary rather than inside the supplier search: that code is
 * QA-hardened and its contract is "a listing carries the Nightly Rate", which stays true.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Prefers the supplier's own total over `price × nights`, since multiplying a rounded nightly
 * rate back up loses cents the supplier actually quoted. It is only trusted when it agrees
 * with the card to within a percent: the listing is priced from its cheapest option, and a
 * first rate that is not that option would otherwise put a different room's price on the card.
 */
export function stayTotalOf(
    listing: { price?: number; roomTypes?: Array<{ gross?: number }> },
    nights: number,
): number | undefined {
    const price = listing.price;
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return undefined;

    const n = nights >= 1 ? nights : 1;
    const derived = round2(price * n);

    const quoted = listing.roomTypes?.[0]?.gross;
    if (typeof quoted === 'number' && quoted > 0 && Math.abs(quoted - derived) <= derived * 0.01) {
        return round2(quoted);
    }
    return derived;
}

export function attachStayTotals<T extends { currency?: string; price?: number; roomTypes?: Array<{ gross?: number; price?: number; currency?: string }> }>(
    listings: readonly T[],
    nights: number,
    retail?: Awaited<ReturnType<typeof hotelDisplayPrices>>,
) {
    const n = nights >= 1 ? nights : 1;
    return listings.map((l) => {
        const stayTotal = stayTotalOf(l, n);
        if (stayTotal === undefined) return { ...l, nights: n };
        if (!retail) return { ...l, nights: n, stayTotal };
        const currency = l.currency || 'USD';
        const roomTypes = l.roomTypes?.map(room => {
            const base = room.gross ?? room.price;
            return base && base > 0 ? { ...room, retail: retail(base, room.currency || currency, n) } : room;
        });
        return { ...l, nights: n, stayTotal, retail: retail(stayTotal, currency, n), ...(roomTypes ? { roomTypes } : {}) };
    });
}
