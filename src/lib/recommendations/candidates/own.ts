import { compactFacts, wants, type CandidateDraft, type CandidateRequest } from '@/lib/recommendations/types';

/**
 * The page's own results, as candidates. They come from the browser, so they are only as
 * trustworthy as the browser. That is enough for ranking: an own pick links to the CheapestGo
 * page, and that page prices the stay or the flight again before anyone pays.
 */
export function ownCandidates(req: CandidateRequest): CandidateDraft[] {
    const currency = req.trip.currency;
    const out: CandidateDraft[] = [];

    if (wants(req, 'hotel')) {
        for (const h of req.ownResults?.hotels ?? []) {
            out.push({
                kind: 'hotel', source: 'cheapestgo', network: null, title: h.name, brand: null,
                facts: compactFacts({ stars: h.stars, rating: h.rating, refundable: h.refundable, area: h.area }),
                price: { amount: h.nightlyRate, currency, basis: 'nightly' },
                target: { type: 'hotel', hotelId: h.id },
            });
        }
    }

    if (wants(req, 'flight')) {
        for (const f of req.ownResults?.flights ?? []) {
            out.push({
                kind: 'flight', source: 'cheapestgo', network: null, title: f.carrier, brand: null,
                facts: compactFacts({ stops: f.stops, durationMinutes: f.durationMinutes, departAt: f.departAt }),
                flight: {
                    departAt: f.departAt, arriveAt: f.arriveAt ?? null, stops: f.stops, durationMinutes: f.durationMinutes,
                    airline: { code: f.airlineCode ?? null, name: f.carrier }, flightNumber: f.flightNumber ?? null,
                },
                price: { amount: f.total, currency, basis: 'total' },
                target: { type: 'flight_offer', offerId: f.offerId },
            });
        }
    }

    return out;
}
