import { z } from 'zod';

/**
 * Airport lounges: passes LoungePair sells (lounges, and its spas, sleep pods, dining and
 * activities), shown under the flight search results for the airports the trip leaves from and
 * lands at, and for a booked trip. CheapestGo sells none of them; each opens LoungePair, which credits the
 * pass to the brand whose `ref` tag the visit carried (app-v2 adds the tag as the visitor leaves).
 *
 * `Lounge` is our shape, not LoungePair's: a provider (`LoungeProvider`) maps its partner's answer
 * onto it, and `safeLounges` (normalize.ts) cleans whatever it maps before it reaches a page.
 */

const iata = z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z]{3}$/, 'expected a three-letter IATA code'));

/** IATA codes, from `least` to 4 of them, upper-cased, repeats dropped, in the order given. */
const codes = (least: number) => z.array(iata).min(least).max(4).transform(list => [...new Set(list)]);

/**
 * POST /api/v2/referrals/lounges: the airports a trip leaves from (`airports`), in the order it
 * leaves them; the airports it lands at (`arrivals`), asked only by the flight search page; and the
 * trip's two ends (`route`), which say whether it is a domestic or an international flight. Without
 * `route` no lounge is left out on that account.
 */
export const LoungeSearch = z.object({
    airports: codes(1),
    arrivals: codes(0).optional(),
    route: z.object({ origin: iata, destination: iata }).optional(),
});
export type LoungeSearch = z.infer<typeof LoungeSearch>;

export type LoungePartner = 'loungepair';

/** `live`: the partner's own data; `mock`: made up, for local development. */
export type LoungeMode = 'live' | 'mock';

/** The kind of flight a trip is, and the kind a lounge's part of the airport is for. */
export type FlightKind = 'international' | 'domestic';

/** What a partner sells at an airport, as our pages name it, in the order they show it. */
export const LOUNGE_KINDS = ['lounge', 'spa', 'sleep', 'dining', 'activity'] as const;
export type LoungeKind = (typeof LOUNGE_KINDS)[number];

/** Who can get to it: travellers flying out, travellers who have landed, or both. */
export const LOUNGE_ACCESS = ['departures', 'arrivals', 'both'] as const;
export type LoungeAccess = (typeof LOUNGE_ACCESS)[number];

export interface LoungePrice {
    amount: number;
    /** ISO 4217, upper case. */
    currency: string;
}

export interface Lounge {
    /** The partner's id for the lounge. */
    id: string;
    name: string;
    /** What it is: a lounge, a spa, sleep pods, somewhere to eat, something to do. */
    kind: LoungeKind;
    /** As the partner writes it: "Terminal 1", "T2". */
    terminal: string | null;
    /** Where in the terminal: "Airside, near gate 25". */
    location: string | null;
    /** One photo, https only. */
    image: string | null;
    /** The headline ("from") price of a pass. */
    price: LoungePrice | null;
    /** The only kind of flight whose travellers can reach the lounge; null: either, or not known. */
    serves: FlightKind | null;
    /** Who can get to it. `departures` when the partner does not say. */
    access: LoungeAccess;
    /** The lounge's page on the partner's site, without our tag. */
    url: string;
}

/** Why an offer a provider sent never reached our pages (lounges.service.ts logs each one). */
export const DROP_REASONS = ['unreadable', 'unknown_kind', 'no_id', 'no_name', 'bad_link', 'duplicate'] as const;
export type DropReason = (typeof DROP_REASONS)[number];

export interface DroppedOffer {
    /** The partner's id for it, when it sent one we can read. */
    id: string | null;
    /** Its name, when it sent one we can read. */
    name: string | null;
    reason: DropReason;
    /** What was wrong, in a few words: the fields that failed, the partner's type, the link's host. */
    detail: string | null;
}

/** One airport's offers as a provider answers them: those it could map, and those it could not. */
export interface ProviderLounges {
    lounges: Lounge[];
    dropped: DroppedOffer[];
}

export interface AirportLounges {
    airport: string;
    /** From api-v2's airport list (lib/airports.ts); null for an airport not on it. */
    city: string | null;
    /** The airport's page on LoungePair, without our tag. */
    airportUrl: string;
    /** Cheapest first, unpriced last. */
    lounges: Lounge[];
}

export interface LoungesAnswer {
    /** One per airport the trip leaves from, in the order asked: what serves departures. */
    airports: AirportLounges[];
    /** One per airport the trip lands at, in the order asked; [] when none were asked about. */
    arrivals: AirportLounges[];
    /** Null when no provider is configured: every airport is then left out. */
    partner: LoungePartner | null;
    mode: LoungeMode | null;
}

/**
 * A source of airport lounges and the rest the partner sells there: one airport at a time, every
 * price in one currency (they are sorted by amount), each offer with its kind and who can get to it.
 */
export interface LoungeProvider {
    readonly partner: LoungePartner;
    readonly mode: LoungeMode;
    /** What it sells at one airport, and what it could not map; throws when the airport cannot be asked. */
    airportLounges(airport: string, signal: AbortSignal): Promise<ProviderLounges>;
}
