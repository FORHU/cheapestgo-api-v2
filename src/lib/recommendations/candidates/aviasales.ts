import { z } from 'zod';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import { travelpayoutsJoined } from '@/lib/recommendations/configured';
import { compactFacts, wants, type CandidateDraft, type CandidateRequest } from '@/lib/recommendations/types';
import { getAirlineName } from '@/types/flights';

const ENDPOINT   = 'https://api.travelpayouts.com/graphql/v1/query';
// A fare's ticket_link is a path under this: the site's root alone answers it with a 404.
const AVIASALES  = 'https://www.aviasales.com/search';
const TIMEOUT_MS = 4_000;
// Agencies selling the same flight come back as fares of their own, so ask for more than are kept.
const FETCH_LIMIT = 40;
/** The most flights offered. With our own cheapest fare they fill the comparison's MAX_OFFERS (compare.ts). */
export const MAX_FARES = 10;

// Every fare cached for the dates, not one per day: grouping NONE. The alias gives one-way and
// round-trip answers the same shape.
const FIELDS = `value currency main_airline departure_at return_at number_of_changes ticket_link
    segments { departure_at arrival_at flight_legs { flight_number } }`;
const ONE_WAY = `query ($params: ParamsOneWay!, $currency: String) {
    fares: prices_one_way(params: $params, paging: { limit: ${FETCH_LIMIT}, offset: 0 }, sorting: VALUE_ASC,
        grouping: NONE, currency: $currency) { ${FIELDS} } }`;
const ROUND_TRIP = `query ($params: ParamsRoundTrip!, $currency: String) {
    fares: prices_round_trip(params: $params, paging: { limit: ${FETCH_LIMIT}, offset: 0 }, sorting: VALUE_ASC,
        grouping: NONE, currency: $currency) { ${FIELDS} } }`;

const Segment = z.object({
    departure_at: z.string(),
    arrival_at:   z.string(),
    flight_legs:  z.array(z.object({ flight_number: z.string() })).min(1),
});
const Fare = z.object({
    value:             z.number().positive(),
    currency:          z.string(),
    main_airline:      z.string(),
    departure_at:      z.string(),
    return_at:         z.string().nullish(),
    number_of_changes: z.number().int().min(0),
    ticket_link:       z.string().startsWith('/'),
    // The outbound flight first, then the return on a round trip.
    segments:          z.array(Segment).min(1),
});
type Fare = z.infer<typeof Fare>;
const Answer = z.object({ data: z.object({ fares: z.array(Fare) }) });

/** The outbound flight's length in minutes, from its own times (each carries its airport's offset). */
function outboundMinutes(f: Fare): number | null {
    const out = f.segments[0];
    const minutes = (Date.parse(out.arrival_at) - Date.parse(out.departure_at)) / 60_000;
    return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : null;
}

/** One flight however many agencies sell it: its flights and their times, both ways. */
const flightKey = (f: Fare): string =>
    [f.main_airline, ...f.segments.map(s => `${s.departure_at}/${s.flight_legs.map(l => l.flight_number).join('+')}`)].join('|');

/**
 * The fares Aviasales users found for this route and these exact dates, cheapest first, one per
 * flight (the cheapest agency's), up to MAX_FARES. Cached prices from the last few days, not live
 * ones: the fare may be gone by the time someone clicks. Exact return dates are rarely cached, so a
 * round trip usually gets none. Any failure yields no candidates; the rest of the answer carries on
 * without them.
 */
export async function aviasalesCandidates(req: CandidateRequest): Promise<CandidateDraft[]> {
    const { trip } = req;
    const origin = trip.origin?.iata;
    const destination = trip.destination.iata;
    // Without all three Travelpayouts values, or with Aviasales left out of the programs joined,
    // its fares' links could not be converted.
    if (!travelpayoutsJoined('Aviasales')) return [];
    if (!wants(req, 'flight') || !origin || !destination || !trip.departDate) return [];

    const params = trip.returnDate
        ? { origin, destination, depart_dates: [trip.departDate], return_dates: [trip.returnDate] }
        : { origin, destination, depart_dates: [trip.departDate] };

    try {
        const res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Access-Token': config.TRAVELPAYOUTS_API_TOKEN ?? '' },
            body: JSON.stringify({
                query: trip.returnDate ? ROUND_TRIP : ONE_WAY,
                variables: { params, currency: trip.currency.toLowerCase() },
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) {
            logger.warn('[recommendations] aviasales refused', { status: res.status });
            return [];
        }
        // A GraphQL error comes back as a 200 with `errors` and no `data`: it fails this parse.
        const parsed = Answer.safeParse(await res.json());
        if (!parsed.success) {
            logger.warn('[recommendations] aviasales answered in an unexpected shape', { issues: parsed.error.issues.slice(0, 3) });
            return [];
        }

        const flights = new Map<string, Fare>();
        for (const f of [...parsed.data.data.fares].sort((a, b) => a.value - b.value)) {
            if (!flights.has(flightKey(f))) flights.set(flightKey(f), f);
        }

        return [...flights.values()].slice(0, MAX_FARES).map((f): CandidateDraft => {
            const out = f.segments[0];
            const stops = out.flight_legs.length - 1;
            const durationMinutes = outboundMinutes(f);
            const flightNumber = `${f.main_airline}${out.flight_legs[0].flight_number}`;
            // A fare quoted in another currency is still a useful option, but its figure would
            // break the Display Currency rule, so it goes without a price.
            const sameCurrency = f.currency.toUpperCase() === trip.currency;
            return {
                kind: 'flight',
                source: 'partner',
                network: 'travelpayouts',
                title: `${flightNumber} ${origin} → ${destination}`,
                brand: 'Aviasales',
                facts: compactFacts({ stops, durationMinutes: durationMinutes ?? undefined, departAt: f.departure_at, returnAt: f.return_at ?? undefined }),
                flight: {
                    departAt: out.departure_at, arriveAt: out.arrival_at, stops, durationMinutes,
                    airline: { code: f.main_airline, name: getAirlineName(f.main_airline) }, flightNumber,
                },
                price: sameCurrency ? { amount: f.value, currency: trip.currency, basis: 'from' } : null,
                target: { type: 'external', url: AVIASALES + f.ticket_link },
            };
        });
    } catch (err) {
        logger.warn('[recommendations] aviasales failed', { err: String(err) });
        return [];
    }
}
