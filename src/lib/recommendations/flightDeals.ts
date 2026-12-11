import { z } from 'zod';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import type { Price, Trip } from '@/lib/recommendations/types';

const ENDPOINT   = 'https://api.travelpayouts.com/aviasales/v3/get_special_offers';
// An offer's link is a path under the site's root, /search/… included.
const AVIASALES  = 'https://www.aviasales.com';
const TIMEOUT_MS = 4_000;
/** The feed gives nine offers a city; the landing page's row shows them all. */
export const MAX_DEALS = 9;

/**
 * One airline special offer from a city: a one-way flight on a set day, at a price one adult paid
 * on Aviasales lately. `url` is the plain Aviasales link until the service converts it.
 */
export type FlightDeal = {
    destination:     { iata: string; name: string };
    airline:         { code: string; name: string };
    flightNumber:    string;
    departAt:        string;
    durationMinutes: number | null;
    price:           Price & { basis: 'from' };
    url:             string;
};

const Offer = z.object({
    origin_name:      z.string(),
    destination:      z.string().min(1),
    destination_name: z.string(),
    airline:          z.string().min(1),
    airline_title:    z.string(),
    flight_number:    z.union([z.string(), z.number()]).transform(String),
    departure_at:     z.string().min(1),
    duration:         z.number().positive().nullish(),
    price:            z.number().positive(),
    link:             z.string().startsWith('/search/'),
});
const Answer = z.object({ data: z.array(z.unknown()), currency: z.string() });

/**
 * The language the feed is asked in. It names places in Korean, but asked in Japanese or Chinese
 * it leaves every name empty, so those pages get English names.
 */
export const feedLocale = (locale: Trip['locale']): 'ko' | 'en' => (locale === 'ko' ? 'ko' : 'en');

/**
 * The airlines' special offers from `origin` (a city or airport code), as Aviasales shows them on
 * its own home page: up to MAX_DEALS one-way flights, cheapest first, each at a cached price in
 * `currency`. An offer in an unexpected shape is left out; an answer in another currency gives no
 * deals, since its figures would break the Display Currency rule. Null when the feed fails or
 * refuses (an airport code it does not know comes back as a 400), so the caller can tell a failure
 * from a city with no offers.
 */
export async function fetchFlightDeals(
    origin: string, currency: string, locale: Trip['locale'],
): Promise<{ originName: string | null; deals: FlightDeal[] } | null> {
    const url = new URL(ENDPOINT);
    url.searchParams.set('origin', origin);
    url.searchParams.set('currency', currency.toLowerCase());
    url.searchParams.set('locale', feedLocale(locale));

    try {
        const res = await fetch(url, {
            headers: { 'X-Access-Token': config.TRAVELPAYOUTS_API_TOKEN ?? '' },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) {
            logger.warn('[recommendations] flight deals refused', { status: res.status, origin });
            return null;
        }
        const parsed = Answer.safeParse(await res.json());
        if (!parsed.success) {
            logger.warn('[recommendations] flight deals answered in an unexpected shape', { origin });
            return null;
        }
        if (parsed.data.currency.toUpperCase() !== currency.toUpperCase()) return { originName: null, deals: [] };

        const offers = parsed.data.data.flatMap(item => {
            const offer = Offer.safeParse(item);
            return offer.success ? [offer.data] : [];
        });
        // The feed's own order is not by price: the cheapest go first.
        const deals = [...offers].sort((a, b) => a.price - b.price).slice(0, MAX_DEALS).map((o): FlightDeal => ({
            destination:     { iata: o.destination, name: o.destination_name || o.destination },
            airline:         { code: o.airline, name: o.airline_title || o.airline },
            flightNumber:    o.flight_number,
            departAt:        o.departure_at,
            durationMinutes: o.duration ?? null,
            price:           { amount: o.price, currency: currency.toUpperCase(), basis: 'from' },
            url:             AVIASALES + o.link,
        }));
        return { originName: offers.find(o => o.origin_name)?.origin_name ?? null, deals };
    } catch (err) {
        logger.warn('[recommendations] flight deals failed', { err: String(err), origin });
        return null;
    }
}

/**
 * Where a visitor's deals leave from when the page names no city: their country's main city, by
 * Cloudflare's CF-IPCountry, as the feed's city codes (SEL is Incheon and Gimpo together). Most of
 * CheapestGo's visitors are in the Philippines, so everyone else, and a request without the
 * header, starts at Manila.
 */
const COUNTRY_CITIES: Record<string, string> = {
    PH: 'MNL', KR: 'SEL', JP: 'TYO', CN: 'BJS', TW: 'TPE', HK: 'HKG', SG: 'SIN', MY: 'KUL',
    ID: 'JKT', TH: 'BKK', VN: 'SGN', AU: 'SYD',
};
export function dealOriginFor(country: string | undefined): string {
    return COUNTRY_CITIES[country?.trim().toUpperCase() ?? ''] ?? 'MNL';
}
