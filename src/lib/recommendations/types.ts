import { z } from 'zod';
import type { TravelokaMarket } from '@/lib/recommendations/travelokaMarkets';

/**
 * What a pick can be. Hotels and flights come from CheapestGo and from partners; the rest are
 * partner-only. `airport_service` is fast track and lounges (ComfortPass).
 */
export const PICK_KINDS = ['hotel', 'flight', 'activity', 'esim', 'insurance', 'transfer', 'airport_service'] as const;
export type PickKind = (typeof PICK_KINDS)[number];

/**
 * Where the asking page is. Becomes the sub id of every partner link (the Travelpayouts `sub_id`,
 * the Partnerize `pubref`), so conversions split by surface.
 */
export const SURFACES = ['hotel_search', 'flight_search', 'property', 'confirmation', 'chat'] as const;
export type Surface = (typeof SURFACES)[number];
export const subIdFor = (surface: Surface): string => `grok_${surface}`;

const day   = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const iata  = z.string().trim().regex(/^[A-Za-z]{3}$/, 'expected a 3-letter IATA code').transform(s => s.toUpperCase());
const short = z.string().trim().min(1).max(60);
const name  = z.string().trim().min(1).max(120);
// The Display Currency (CONTEXT.md): every price in an answer is in it, or is left out.
const currency = z.string().trim().regex(/^[A-Za-z]{3}$/).transform(s => s.toUpperCase());
const locale   = z.enum(['en', 'ko', 'ja', 'zh']);

const TripSchema = z.object({
    destination: z.object({
        city:        short,
        countryCode: z.string().trim().regex(/^[A-Za-z]{2}$/).transform(s => s.toUpperCase()).optional(),
        iata:        iata.optional(),
    }),
    origin:     z.object({ city: short.optional(), iata: iata.optional() }).optional(),
    checkIn:    day.optional(),
    checkOut:   day.optional(),
    departDate: day.optional(),
    returnDate: day.optional(),
    adults:     z.number().int().min(1).max(9),
    children:   z.number().int().min(0).max(8).optional(),
    currency,
    locale,
})
    .refine(t => !t.checkIn || !t.checkOut || t.checkOut > t.checkIn,
        { message: 'checkOut must be after checkIn', path: ['checkOut'] })
    .refine(t => !t.departDate || !t.returnDate || t.returnDate >= t.departDate,
        { message: 'returnDate must be on or after departDate', path: ['returnDate'] });

/**
 * The body of POST /api/v2/recommendations (the "Picked for your trip" strip), and the trip the
 * candidate builders read. `ownResults` comes from the browser and is untrusted: it is capped here,
 * and every own offer links back to a CheapestGo page that prices it again. `want` narrows the
 * kinds the builders gather; `limit` caps the strip's picks.
 */
export const RecommendationsRequest = z.object({
    surface: z.enum(SURFACES),
    trip:    TripSchema,
    ownResults: z.object({
        hotels: z.array(z.object({
            id:          short,
            name,
            nightlyRate: z.number().positive(),
            stars:       z.number().min(0).max(5).optional(),
            rating:      z.number().min(0).max(10).optional(),
            refundable:  z.boolean().optional(),
            area:        short.optional(),
        })).max(10).optional(),
        flights: z.array(z.object({
            offerId:         short,
            carrier:         short,
            total:           z.number().positive(),
            stops:           z.number().int().min(0).max(5),
            durationMinutes: z.number().int().positive(),
            departAt:        short,
            // What the flight's card also shows. A page that predates them sends none.
            arriveAt:        short.optional(),
            airlineCode:     short.optional(),
            flightNumber:    short.optional(),
        })).max(10).optional(),
    }).optional(),
    want:  z.array(z.enum(PICK_KINDS)).min(1).optional(),
    limit: z.number().int().min(1).max(6).default(4),
});
export type RecommendationsRequest = z.infer<typeof RecommendationsRequest>;
/** What the candidate builders read: a request without the strip's `limit`, so the comparison's will do. */
export type CandidateRequest = Omit<RecommendationsRequest, 'limit'>;
export type Trip = RecommendationsRequest['trip'];

/** Whose product a pick is. */
export type Source = 'cheapestgo' | 'partner';
/**
 * How a partner link earns:
 *   - `travelpayouts`: converted by the Travelpayouts Links API once the picks are chosen;
 *   - `partnerize`: wrapped in the campaign's Partnerize tracking link, built here with no API call;
 *   - `direct`: a program's own referral link, used as issued.
 */
export type Network = 'travelpayouts' | 'partnerize' | 'direct';
export type Price  = { amount: number; currency: string; basis: 'nightly' | 'total' | 'from' };
export type Target =
    | { type: 'hotel'; hotelId: string }
    | { type: 'flight_offer'; offerId: string }
    | { type: 'external'; url: string };
export type Facts = Record<string, string | number | boolean>;
/** What a deal's card shows besides its title (a RECOMMENDATION_DEAL_* variable, deals.ts). */
export type PickDeal = { endsOn: string | null; code: string | null; terms: string | null };
/**
 * What a flight's card shows, of the outbound flight: when it leaves and lands (local airport
 * times, as the source gave them), its stops, its length, and whose flight it is. What the source
 * does not say is null.
 */
export type FlightDetails = {
    departAt:        string;
    arriveAt:        string | null;
    stops:           number;
    durationMinutes: number | null;
    airline:         { code: string | null; name: string };
    flightNumber:    string | null;   // with its airline's code, e.g. 5J188
};

/**
 * One option a builder gathered. For Travelpayouts partners, `target.url` is the unconverted
 * partner URL; for Partnerize and direct partners it is already the tracked link. `facts` were what
 * Grok ranked on; nothing reads them now (spec, out of scope).
 */
export type Candidate = {
    id:      string;
    kind:    PickKind;
    source:  Source;
    network: Network | null;   // null for CheapestGo's own; never sent to the browser
    title:   string;
    brand:   string | null;
    facts:   Facts;
    price:   Price | null;
    target:  Target;
    deal?:   PickDeal;         // only on a deal
    flight?: FlightDetails;    // only on a flight with its details
};
/** A candidate before the service numbers it. */
export type CandidateDraft = Omit<Candidate, 'id'>;

/** A candidate as the browser sees it (toPick, recommendations.service.ts). */
export type RecommendedPick = {
    kind:      PickKind;
    source:    Source;
    title:     string;
    brand:     string | null;
    price:     Price | null;
    target:    Target;
    sponsored: boolean;
    deal:      PickDeal | null;
    flight:    FlightDetails | null;
};
/**
 * Who the answer was for: the visitor's country as Cloudflare reported it (null without the header),
 * and the Traveloka campaign that country got (null when there is none).
 */
export type RecommendationsMarket = { country: string | null; traveloka: TravelokaMarket | null };
/** The strip's answer: its picks in order (rankPicks, ranking.ts). */
export type RecommendationsResponse = { requestId: string; picks: RecommendedPick[]; market: RecommendationsMarket };

/** The pages a price comparison is for. The page decides the kind: hotels, or flights. */
export const COMPARE_SURFACES = ['hotel_search', 'flight_search'] as const;

/**
 * The body of POST /api/v2/recommendations/compare: a trip and the page's own results, for one of
 * the two search pages. No `want`: only the page's kind is compared. No `limit`: the comparison
 * keeps to its own (MAX_OFFERS and MAX_COMPARE, compare.ts).
 * Spec: cheapestgo-app-v2/docs/superpowers/specs/2026-12-10-price-comparison-design.md
 */
export const CompareRequest = RecommendationsRequest
    .omit({ want: true, limit: true })
    .extend({ surface: z.enum(COMPARE_SURFACES) });
export type CompareRequest = z.infer<typeof CompareRequest>;
export type CompareKind = Extract<PickKind, 'hotel' | 'flight'>;

/** The figure a compared offer is ranked on and shown as: one night's stay, or one traveller's fare. */
export type RankPrice = { amount: number; currency: string; per: 'night' | 'traveller' };
export type ComparedOffer = RecommendedPick & { rankPrice: RankPrice };
export type CompareResponse = {
    requestId: string;
    kind:      CompareKind;
    /** Priced, cheapest first: CheapestGo's cheapest, and each partner fare (rankOffers, compare.ts). */
    offers:    ComparedOffer[];
    /** Partners with no price, one per brand, in BRAND_ORDER (compare.ts). */
    compare:   RecommendedPick[];
    market:    RecommendationsMarket;
};

/**
 * The query of GET /api/v2/recommendations/flight-deals: the airlines' special offers from a city,
 * for the landing page. Without `origin` the visitor's country picks the city (dealOriginFor,
 * flightDeals.ts).
 */
export const FlightDealsQuery = z.object({
    origin:   iata.optional(),
    currency,
    locale:   locale.default('en'),
});
export type FlightDealsQuery = z.infer<typeof FlightDealsQuery>;

export function wants(req: { want?: PickKind[] }, kind: PickKind): boolean {
    return !req.want || req.want.includes(kind);
}

export function compactFacts(input: Record<string, string | number | boolean | undefined>): Facts {
    const out: Facts = {};
    for (const [key, value] of Object.entries(input)) if (value !== undefined) out[key] = value;
    return out;
}
