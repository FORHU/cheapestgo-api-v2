import { z } from 'zod';

/**
 * Airport lounges: passes LoungePair sells, shown under the flight search results for the airports
 * the trip leaves from. CheapestGo sells none of them; each opens LoungePair, which credits the
 * pass to the brand whose `ref` tag the visit carried (app-v2 adds the tag as the visitor leaves).
 *
 * `Lounge` is our shape, not LoungePair's: a provider (`LoungeProvider`) maps its partner's answer
 * onto it, and `safeLounges` (normalize.ts) cleans whatever it maps before it reaches a page.
 */

const iata = z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z]{3}$/, 'expected a three-letter IATA code'));

/** POST /api/v2/referrals/lounges: the airports a trip leaves from, in the order it leaves them. */
export const LoungeSearch = z.object({
    airports: z.array(iata).min(1).max(4).transform(codes => [...new Set(codes)]),
});
export type LoungeSearch = z.infer<typeof LoungeSearch>;

export type LoungePartner = 'loungepair';

/** `live`: the partner's own data; `mock`: made up, for local development. */
export type LoungeMode = 'live' | 'mock';

export interface LoungePrice {
    amount: number;
    /** ISO 4217, upper case. */
    currency: string;
}

export interface Lounge {
    /** The partner's id for the lounge. */
    id: string;
    name: string;
    /** As the partner writes it: "Terminal 1", "T2". */
    terminal: string | null;
    /** Where in the terminal: "Airside, near gate 25". */
    location: string | null;
    /** One photo, https only. */
    image: string | null;
    /** The headline ("from") price of a pass. */
    price: LoungePrice | null;
    /** The lounge's page on the partner's site, without our tag. */
    url: string;
}

export interface AirportLounges {
    airport: string;
    /** From api-v2's airport list (lib/airports.ts); null for an airport not on it. */
    city: string | null;
    /** The airport's page on LoungePair, without our tag: "See all" opens it. */
    airportUrl: string;
    /** Cheapest first, unpriced last. */
    lounges: Lounge[];
}

export interface LoungesAnswer {
    /** One per airport asked, in the order asked. */
    airports: AirportLounges[];
    /** Null when no provider is configured: every airport is then left out. */
    partner: LoungePartner | null;
    mode: LoungeMode | null;
}

/** A source of airport lounges: one airport at a time. */
export interface LoungeProvider {
    readonly partner: LoungePartner;
    readonly mode: LoungeMode;
    airportLounges(airport: string, signal: AbortSignal): Promise<Lounge[]>;
}
