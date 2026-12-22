import { z } from 'zod';
import type { CabinClass } from '@/types/flights';

/**
 * Referral flight offers: fares a partner sells on its own site, shown on the flight search page in
 * the "Recommended Referrals" section under our own (Duffel) offers. CheapestGo books none of them;
 * each opens the partner through a referral link that credits the booking to us.
 *
 * A provider (`ReferralFlightProvider`) answers the page's own search in its partner's terms, and
 * the service (services/referralFlights.service.ts) turns its results into offers the app's flight
 * card already draws (`ReferralFlightOffer`).
 */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const iata = z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z]{3}$/, 'expected a three-letter IATA code'));

/**
 * The search, exactly as the flight search page sends it to POST /flights/search (airport codes it
 * has already resolved, the same dates, travellers and cabin), plus the currency its cards print in.
 */
export const ReferralFlightSearch = z.object({
    origin:        iata,
    destination:   iata,
    departureDate: isoDate,
    returnDate:    isoDate.nullish().transform(v => v ?? null),
    adults:        z.coerce.number().int().min(1).max(9),
    children:      z.coerce.number().int().min(0).max(9).default(0),
    infants:       z.coerce.number().int().min(0).max(9).default(0),
    cabinClass:    z.enum(['economy', 'premium_economy', 'business', 'first']).default('economy'),
    currency:      z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z]{3}$/)).default('USD'),
}).refine(s => s.origin !== s.destination, { message: 'origin and destination are the same', path: ['destination'] })
    .refine(s => !s.returnDate || s.returnDate >= s.departureDate, { message: 'return is before departure', path: ['returnDate'] });
export type ReferralFlightSearch = z.infer<typeof ReferralFlightSearch>;

/** One flight between two airports. Times are ISO 8601 with the airport's own UTC offset. */
export interface ReferralLeg {
    origin:       string;
    destination:  string;
    departureAt:  string;
    arrivalAt:    string;
    /** The operating airline's IATA code. */
    airline:      string;
    /** The flight's number with its airline's code: KE739. */
    flightNumber: string;
}

/** One direction of the trip: the outbound, then the return on a round trip. */
export interface ReferralSlice {
    departureAt: string;
    arrivalAt:   string;
    legs:        ReferralLeg[];
}

/** The partners whose fares can be offered. */
export type ReferralPartner = 'aviasales';

/** How a provider learns its fares: cached prices, a live search, or made up (local development). */
export type ReferralMode = 'data' | 'search' | 'mock';

/** One fare as a provider found it, before it becomes an offer. */
export interface ReferralFlightResult {
    partner:    ReferralPartner;
    /** The same flights and fare from the same provider have the same id. */
    id:         string;
    /** One adult's fare, taxes included, in `currency`. */
    price:      { amount: number; currency: string };
    /** The airline that sells the ticket. */
    mainAirline: string;
    slices:     ReferralSlice[];
    /** The whole trip's flying and connecting time, in minutes. */
    totalDurationMinutes: number;
    /** When the partner last saw this price, for a cached one (ISO 8601); null for a live price. */
    foundAt:    string | null;
    /** The partner's own path to this fare, which `buildDeepLink` turns into the referral link. */
    ticketPath: string;
    cabinClass: CabinClass;
}

/**
 * A source of referral flight fares. One per partner and way of asking it: Aviasales' Data API,
 * later its Flight Search API, and a mock for local development.
 */
export interface ReferralFlightProvider {
    readonly partner: ReferralPartner;
    readonly mode:    ReferralMode;
    /**
     * The partner's fares for the search, in any order. Throws when the partner cannot answer; an
     * answer of no fares is an empty list. `signal` aborts the call (the service's timeout).
     */
    searchFlights(search: ReferralFlightSearch, signal: AbortSignal): Promise<ReferralFlightResult[]>;
    /** The partner's booking or search page for this fare, carrying our referral marker. */
    buildDeepLink(result: ReferralFlightResult): string;
}

// ─── The offer the app draws ──────────────────────────────────────────────────

/**
 * One end of a segment, as the app's flight card reads it: Local Airport Time with no offset, the
 * same as Duffel's offers (lib/flights/duffel.ts `parseDuffelOffer`).
 */
export interface ReferralSegmentEnd {
    airport: string;
    time:    string;
}

export interface ReferralSegment {
    segmentIndex: number;
    airline:      string;
    airlineName?: string;
    origin:       string;
    destination:  string;
    flightNumber: string;
    departure:    ReferralSegmentEnd;
    arrival:      ReferralSegmentEnd;
    duration:     number;
    stops:        number;
    cabinClass:   CabinClass;
}

/**
 * A referral fare in the shape of a flight search offer (the app's `FlightOffer`), so the page draws
 * it with the same card. `source` and `referral` are what set it apart; everything we cannot know
 * about the fare (refund terms, bags) is left out rather than guessed.
 */
export interface ReferralFlightOffer {
    offerId:   string;
    provider:  ReferralPartner;
    source:    ReferralPartner;
    price: {
        /** An estimate for the party: one adult's fare for each adult and child. */
        total:         number;
        base:          number;
        taxes:         number;
        currency:      string;
        pricePerAdult: number;
    };
    segments:       ReferralSegment[];
    totalDuration:  number;
    sliceDurations: number[];
    totalStops:     number;
    refundable:     boolean;
    tripType:       'one-way' | 'round-trip';
    normalizedPriceUsd: number;
    bestScore:      number;
    physicalFlightId: string;
    referral: {
        partner:       ReferralPartner;
        /** Where "Book on Aviasales" goes: the fare on the partner's site, with our marker. */
        deepLink:      string;
        /** A cached price the partner saw recently, not a live one: "Recently found price". */
        recentlyFound: boolean;
        foundAt:       string | null;
    };
}

export interface ReferralFlightsAnswer {
    /** Cheapest first. Empty when the partner has none, is not configured, or failed. */
    offers:  ReferralFlightOffer[];
    partner: ReferralPartner | null;
    mode:    ReferralMode | null;
}
