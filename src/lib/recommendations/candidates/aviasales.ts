import { z } from 'zod';
import { config } from '@/config';
import { logger } from '@/lib/logger';
import { travelpayoutsJoined } from '@/lib/recommendations/configured';
import { compactFacts, wants, type CandidateDraft, type CandidateRequest } from '@/lib/recommendations/types';

const ENDPOINT   = 'https://api.travelpayouts.com/aviasales/v3/prices_for_dates';
const AVIASALES  = 'https://www.aviasales.com';
const TIMEOUT_MS = 4_000;
// With our own cheapest fare, this many fills the comparison's MAX_OFFERS rows (compare.ts).
const MAX_FARES  = 4;

const Fare = z.object({
    price:         z.number().positive(),
    airline:       z.string(),
    flight_number: z.union([z.number(), z.string()]).optional(),
    departure_at:  z.string(),
    return_at:     z.string().optional(),
    transfers:     z.number().int().min(0),
    duration:      z.number().optional(),  // the whole trip, both ways on a return
    duration_to:   z.number().optional(),  // the outbound flight
    link:          z.string().startsWith('/'),
});
const PricesForDates = z.object({ success: z.literal(true), currency: z.string().optional(), data: z.array(Fare) });

/**
 * The cheapest fares Aviasales users found for this route and these dates in the last 48 hours.
 * A "from" price, not a live one: the fare may be gone by the time someone clicks. Any failure
 * yields no candidates; the rest of the recommendation carries on without them.
 */
export async function aviasalesCandidates(req: CandidateRequest): Promise<CandidateDraft[]> {
    const { trip } = req;
    const origin = trip.origin?.iata;
    const destination = trip.destination.iata;
    // Without all three Travelpayouts values, or with Aviasales left out of the programs joined,
    // its fares' links could not be converted.
    if (!travelpayoutsJoined('Aviasales')) return [];
    if (!wants(req, 'flight') || !origin || !destination || !trip.departDate) return [];

    const url = new URL(ENDPOINT);
    url.searchParams.set('origin', origin);
    url.searchParams.set('destination', destination);
    url.searchParams.set('departure_at', trip.departDate);
    if (trip.returnDate) url.searchParams.set('return_at', trip.returnDate);
    url.searchParams.set('one_way', trip.returnDate ? 'false' : 'true');
    url.searchParams.set('currency', trip.currency.toLowerCase());
    url.searchParams.set('sorting', 'price');
    url.searchParams.set('limit', String(MAX_FARES));

    try {
        const res = await fetch(url, {
            headers: { 'X-Access-Token': config.TRAVELPAYOUTS_API_TOKEN ?? '' },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) {
            logger.warn('[recommendations] aviasales refused', { status: res.status });
            return [];
        }
        const parsed = PricesForDates.safeParse(await res.json());
        if (!parsed.success) {
            logger.warn('[recommendations] aviasales answered in an unexpected shape', { issues: parsed.error.issues.slice(0, 3) });
            return [];
        }
        // A fare quoted in another currency is still a useful option, but its figure would break
        // the Display Currency rule, so it goes without a price.
        const sameCurrency = (parsed.data.currency ?? trip.currency).toUpperCase() === trip.currency;

        return parsed.data.data.slice(0, MAX_FARES).map((f): CandidateDraft => ({
            kind: 'flight',
            source: 'partner',
            network: 'travelpayouts',
            title: `${f.airline}${f.flight_number ?? ''} ${origin} → ${destination}`,
            brand: 'Aviasales',
            facts: compactFacts({ stops: f.transfers, durationMinutes: f.duration, departAt: f.departure_at, returnAt: f.return_at }),
            flight: { departAt: f.departure_at, stops: f.transfers, durationMinutes: f.duration_to ?? f.duration ?? null },
            price: sameCurrency ? { amount: f.price, currency: trip.currency, basis: 'from' } : null,
            target: { type: 'external', url: AVIASALES + f.link },
        }));
    } catch (err) {
        logger.warn('[recommendations] aviasales failed', { err: String(err) });
        return [];
    }
}
