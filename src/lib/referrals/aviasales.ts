import { z } from 'zod';
import { logger } from '@/lib/logger';
import { takeTravelpayoutsCall, travelpayoutsAnswered } from '@/lib/referrals/rateLimit';
import type {
    ReferralFlightProvider, ReferralFlightResult, ReferralFlightSearch, ReferralMode, ReferralSlice,
} from '@/lib/referrals/types';
import type { CabinClass } from '@/types/flights';

/**
 * Aviasales, through Travelpayouts.
 *
 * Two ways to ask it, chosen by AVIASALES_MODE:
 *   - `data` (the default): the Data API's cached prices — fares Aviasales users found in the last
 *     few days for this route and these exact dates. Open to every partner. A price may have moved
 *     by the time someone clicks, which is why the card says "Recently found price".
 *   - `search`: the real-time Flight Search API. It needs Travelpayouts' separate approval, so it is
 *     not built: `AviasalesSearchApiClient` is where it goes, and until then that mode answers no
 *     fares (the section stays hidden) with one warning in the log.
 *
 * Every link goes to aviasales.com with our Travelpayouts marker, which is how a booking made there
 * is credited to CheapestGo.
 */

const GRAPHQL_ENDPOINT = 'https://api.travelpayouts.com/graphql/v1/query';
/** A fare's ticket_link is a path under this; the site's root alone answers it with a 404. */
export const AVIASALES_SEARCH = 'https://www.aviasales.com/search';
/** The most fares one call may ask for (the API refuses more than 400). */
const FETCH_LIMIT = 400;

/** Our cabins in Aviasales' trip classes. */
const TRIP_CLASS: Record<CabinClass, 'Y' | 'W' | 'C' | 'F'> = {
    economy: 'Y', premium_economy: 'W', business: 'C', first: 'F',
};

/** 2027-01-12 → 1201, the date in Aviasales' search paths. */
const dayMonth = (day: string) => day.slice(8, 10) + day.slice(5, 7);

/**
 * Aviasales' own search for the route, dates and adults: /ICN1201NRT1 one way, /ICN1201NRT16011
 * there and back (origin, day and month, destination, return day and month, adults).
 */
export function aviasalesSearchPath(search: Pick<ReferralFlightSearch, 'origin' | 'destination' | 'departureDate' | 'returnDate' | 'adults'>): string {
    const back = search.returnDate ? dayMonth(search.returnDate) : '';
    return `/${search.origin}${dayMonth(search.departureDate)}${search.destination}${back}${search.adults}`;
}

/** The page a fare's path opens, with our marker when one is set. */
export function aviasalesDeepLink(ticketPath: string, marker: string | undefined): string {
    const url = new URL(AVIASALES_SEARCH + ticketPath);
    if (marker) url.searchParams.set('marker', marker);
    return url.toString();
}

/**
 * A cached fare's path names one adult (its price is one adult's). An adults-only search asks for
 * its own count, so Aviasales opens on the same search; the path is left alone when children or
 * infants come too, rather than guess how Aviasales writes them.
 */
export function withAdults(ticketPath: string, search: Pick<ReferralFlightSearch, 'adults' | 'children' | 'infants'>): string {
    if (search.children > 0 || search.infants > 0 || search.adults === 1) return ticketPath;
    return ticketPath.replace(/^(\/[A-Z]{3}\d{4}[A-Z]{3}(?:\d{4})?)1(?=\?|$)/, `$1${search.adults}`);
}

// ─── Data API (GraphQL) ──────────────────────────────────────────────────────

// Every fare cached for these dates, not one per day: grouping NONE. The alias gives one-way and
// round-trip answers the same shape.
const FIELDS = `value currency main_airline departure_at return_at found_at duration ticket_link
    segments { departure_at arrival_at flight_legs { origin destination departure_at arrival_at flight_number operating_carrier } }`;
const ONE_WAY = `query ($params: ParamsOneWay!, $currency: String) {
    fares: prices_one_way(params: $params, paging: { limit: ${FETCH_LIMIT}, offset: 0 }, sorting: VALUE_ASC,
        grouping: NONE, currency: $currency) { ${FIELDS} } }`;
const ROUND_TRIP = `query ($params: ParamsRoundTrip!, $currency: String) {
    fares: prices_round_trip(params: $params, paging: { limit: ${FETCH_LIMIT}, offset: 0 }, sorting: VALUE_ASC,
        grouping: NONE, currency: $currency) { ${FIELDS} } }`;

const Leg = z.object({
    origin:            z.string(),
    destination:       z.string(),
    departure_at:      z.string(),
    arrival_at:        z.string(),
    flight_number:     z.string(),
    operating_carrier: z.string(),
});
const Segment = z.object({
    departure_at: z.string(),
    arrival_at:   z.string(),
    flight_legs:  z.array(Leg).min(1),
});
const Fare = z.object({
    value:        z.number().positive(),
    currency:     z.string(),
    main_airline: z.string(),
    found_at:     z.number().nullish(),
    duration:     z.number().nonnegative().nullish(),
    ticket_link:  z.string().startsWith('/'),
    // The outbound first, then the return on a round trip.
    segments:     z.array(Segment).min(1),
});
type Fare = z.infer<typeof Fare>;
const Answer = z.object({ data: z.object({ fares: z.array(z.unknown()) }) });

/** Why Aviasales gave no fares: the caller logs it and hides the section. */
export class AviasalesError extends Error {
    constructor(message: string, readonly detail: Record<string, unknown> = {}) {
        super(message);
        this.name = 'AviasalesError';
    }
}

const minutesBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 60_000);

function toResult(f: Fare, search: ReferralFlightSearch): ReferralFlightResult {
    const slices: ReferralSlice[] = f.segments.map(s => ({
        departureAt: s.departure_at,
        arrivalAt:   s.arrival_at,
        legs: s.flight_legs.map(l => ({
            origin:       l.origin,
            destination:  l.destination,
            departureAt:  l.departure_at,
            arrivalAt:    l.arrival_at,
            airline:      l.operating_carrier,
            flightNumber: `${l.operating_carrier}${l.flight_number}`,
        })),
    }));
    const flown = slices.reduce((sum, s) => sum + Math.max(0, minutesBetween(s.departureAt, s.arrivalAt)), 0);
    return {
        partner:    'aviasales',
        // One flight however many agencies sell it: the airline, and each leg's flight and time.
        id: [f.main_airline, ...slices.flatMap(s => s.legs.map(l => `${l.flightNumber}@${l.departureAt}`))].join('|'),
        price:      { amount: f.value, currency: f.currency.toUpperCase() },
        mainAirline: f.main_airline,
        slices,
        totalDurationMinutes: f.duration && f.duration > 0 ? f.duration : flown,
        foundAt:    f.found_at ? new Date(f.found_at * 1000).toISOString() : null,
        ticketPath: withAdults(f.ticket_link, search),
        cabinClass: search.cabinClass,
    };
}

/** The Data API's cached fares for a search. Throws AviasalesError when it cannot answer. */
export async function aviasalesDataFares(
    search: ReferralFlightSearch, token: string, signal: AbortSignal,
): Promise<ReferralFlightResult[]> {
    const params = {
        origin:       search.origin,
        destination:  search.destination,
        depart_dates: [search.departureDate],
        trip_class:   TRIP_CLASS[search.cabinClass],
        ...(search.returnDate ? { return_dates: [search.returnDate] } : {}),
    };
    if (!(await takeTravelpayoutsCall())) {
        throw new AviasalesError('Travelpayouts call budget spent for this minute');
    }
    const res = await fetch(GRAPHQL_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Access-Token': token },
        body: JSON.stringify({
            query: search.returnDate ? ROUND_TRIP : ONE_WAY,
            variables: { params, currency: search.currency.toLowerCase() },
        }),
        signal,
    });
    travelpayoutsAnswered(res.status, res.headers);
    if (!res.ok) throw new AviasalesError('Aviasales refused', { status: res.status });

    // A GraphQL error comes back as a 200 with `errors` and no `data`: it fails this parse.
    const parsed = Answer.safeParse(await res.json());
    if (!parsed.success) {
        throw new AviasalesError('Aviasales answered in an unexpected shape', { issues: parsed.error.issues.slice(0, 3) });
    }
    // A fare that does not parse is left out on its own, not the whole answer with it.
    const fares: Fare[] = [];
    let skipped = 0;
    for (const raw of parsed.data.data.fares) {
        const fare = Fare.safeParse(raw);
        if (fare.success) fares.push(fare.data);
        else skipped++;
    }
    if (skipped > 0) logger.warn('[referrals] aviasales fares left out: unexpected shape', { skipped, kept: fares.length });
    return fares.map(f => toResult(f, search));
}

// ─── Flight Search API (not built) ───────────────────────────────────────────

/**
 * The real-time Flight Search API (AVIASALES_MODE=search). It needs Travelpayouts' approval, and it
 * answers in two steps — start a search, then poll for results — signed with an MD5 of the
 * request. Build it here once approved; the provider and everything after it stay as they are.
 */
export async function aviasalesSearchApiFares(
    _search: ReferralFlightSearch, _token: string, _signal: AbortSignal,
): Promise<ReferralFlightResult[]> {
    throw new AviasalesError('AVIASALES_MODE=search is not built yet: it needs Travelpayouts approval for the Flight Search API');
}

// ─── Provider ────────────────────────────────────────────────────────────────

export class AviasalesProvider implements ReferralFlightProvider {
    readonly partner = 'aviasales' as const;

    constructor(
        private readonly token: string,
        private readonly marker: string,
        readonly mode: Exclude<ReferralMode, 'mock'> = 'data',
    ) {}

    searchFlights(search: ReferralFlightSearch, signal: AbortSignal): Promise<ReferralFlightResult[]> {
        return this.mode === 'search'
            ? aviasalesSearchApiFares(search, this.token, signal)
            : aviasalesDataFares(search, this.token, signal);
    }

    buildDeepLink(result: ReferralFlightResult): string {
        return aviasalesDeepLink(result.ticketPath, this.marker);
    }
}
