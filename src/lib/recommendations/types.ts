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
    // The Display Currency (CONTEXT.md): every price in the answer is in it, or is left out.
    currency:   z.string().trim().regex(/^[A-Za-z]{3}$/).transform(s => s.toUpperCase()),
    locale:     z.enum(['en', 'ko', 'ja', 'zh']),
})
    .refine(t => !t.checkIn || !t.checkOut || t.checkOut > t.checkIn,
        { message: 'checkOut must be after checkIn', path: ['checkOut'] })
    .refine(t => !t.departDate || !t.returnDate || t.returnDate >= t.departDate,
        { message: 'returnDate must be on or after departDate', path: ['returnDate'] });

/**
 * The body of POST /api/v2/recommendations. `ownResults` comes from the browser and is untrusted:
 * it is capped here, and every own pick links back to a CheapestGo page that prices it again.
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
        })).max(10).optional(),
    }).optional(),
    want:  z.array(z.enum(PICK_KINDS)).min(1).optional(),
    limit: z.number().int().min(1).max(6).default(4),
});
export type RecommendationsRequest = z.infer<typeof RecommendationsRequest>;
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
 * One option Grok may choose. For Travelpayouts partners, `target.url` is the unconverted partner
 * URL; for Partnerize and direct partners it is already the tracked link.
 */
export type Candidate = {
    id:      string;
    kind:    PickKind;
    source:  Source;
    network: Network | null;   // null for CheapestGo's own; never sent to Grok or to the browser
    title:   string;
    brand:   string | null;
    facts:   Facts;
    price:   Price | null;
    target:  Target;
    deal?:   PickDeal;         // only on a deal; Grok sees `facts.deal` instead
};
/** A candidate before the service numbers it. */
export type CandidateDraft = Omit<Candidate, 'id'>;

export type RankedId = { id: string; reason: string | null };
export type Ranker = 'grok' | 'fallback' | 'disabled';

export type RecommendedPick = {
    kind:      PickKind;
    source:    Source;
    title:     string;
    brand:     string | null;
    reason:    string | null;
    price:     Price | null;
    target:    Target;
    sponsored: boolean;
    deal:      PickDeal | null;
};
/**
 * Who the answer was for: the visitor's country as Cloudflare reported it (null without the header),
 * and the Traveloka campaign that country got (null when there is none). Not cached: two visitors
 * on the same campaign share a cached answer, and each sees their own country here.
 */
export type RecommendationsMarket = { country: string | null; traveloka: TravelokaMarket | null };
export type RecommendationsResponse = {
    requestId: string; ranker: Ranker; picks: RecommendedPick[]; market: RecommendationsMarket;
};

export function wants(req: { want?: PickKind[] }, kind: PickKind): boolean {
    return !req.want || req.want.includes(kind);
}

export function compactFacts(input: Record<string, string | number | boolean | undefined>): Facts {
    const out: Facts = {};
    for (const [key, value] of Object.entries(input)) if (value !== undefined) out[key] = value;
    return out;
}
