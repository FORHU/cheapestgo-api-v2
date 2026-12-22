import { referralAirlineName } from '@/lib/referrals/airlines';
import type {
    ReferralFlightOffer, ReferralFlightResult, ReferralFlightSearch, ReferralSegment,
} from '@/lib/referrals/types';

/** ISO 8601 with an offset → Local Airport Time with none, as Duffel's offers carry it. */
export function localTime(iso: string): string {
    const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?/.exec(iso);
    return m ? `${m[1]}:${m[2] ?? '00'}` : iso;
}

/** Minutes between two ISO times; each carries its own airport's offset, so time zones cancel out. */
export const minutesBetween = (from: string, to: string): number =>
    Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));

/**
 * One fare as the app's flight card draws it (the app's `FlightOffer`): one segment per flight,
 * grouped into directions by `segmentIndex`, so the card counts stops and draws the itinerary as it
 * does for our own offers. The price is one adult's fare; the total is that for each adult and
 * child, an estimate. Refund terms and bags are unknown for a cached fare and are left out, never
 * guessed: the card shows none for a referral offer.
 */
export function toReferralOffer(
    result: ReferralFlightResult, search: ReferralFlightSearch, deepLink: string,
): ReferralFlightOffer {
    const segments: ReferralSegment[] = result.slices.flatMap((slice, segmentIndex) => slice.legs.map(leg => ({
        segmentIndex,
        airline:      leg.airline,
        airlineName:  referralAirlineName(leg.airline),
        origin:       leg.origin,
        destination:  leg.destination,
        flightNumber: leg.flightNumber,
        departure:    { airport: leg.origin, time: localTime(leg.departureAt) },
        arrival:      { airport: leg.destination, time: localTime(leg.arrivalAt) },
        duration:     minutesBetween(leg.departureAt, leg.arrivalAt),
        stops:        0,
        cabinClass:   result.cabinClass,
    })));
    const travellers = search.adults + search.children;
    const total = Math.round(result.price.amount * travellers * 100) / 100;
    return {
        offerId:  `${result.partner}:${result.id}`,
        provider: result.partner,
        source:   result.partner,
        price: {
            total,
            base:          total,
            taxes:         0,
            currency:      result.price.currency,
            pricePerAdult: result.price.amount,
        },
        segments,
        totalDuration:  result.totalDurationMinutes,
        sliceDurations: result.slices.map(s => minutesBetween(s.departureAt, s.arrivalAt)),
        totalStops:     result.slices.reduce((sum, s) => sum + s.legs.length - 1, 0),
        refundable:     false,
        tripType:       result.slices.length > 1 ? 'round-trip' : 'one-way',
        normalizedPriceUsd: result.price.currency === 'USD' ? result.price.amount : 0,
        bestScore:      0,
        physicalFlightId: result.id,
        referral: {
            partner:       result.partner,
            deepLink,
            recentlyFound: result.foundAt !== null,
            foundAt:       result.foundAt,
        },
    };
}

/**
 * Cheapest first, one offer per flight: the same flights sold by several agencies come back as
 * fares of their own, and only the cheapest is worth a card. Equal prices keep the partner's order.
 */
export function cheapestPerFlight(results: ReferralFlightResult[]): ReferralFlightResult[] {
    const byFlight = new Map<string, ReferralFlightResult>();
    for (const r of [...results].sort((a, b) => a.price.amount - b.price.amount)) {
        if (!byFlight.has(r.id)) byFlight.set(r.id, r);
    }
    return [...byFlight.values()];
}
