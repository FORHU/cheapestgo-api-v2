import { config } from '@/config';
import type { Deal } from '@/lib/recommendations/deals';
import { partnerizeLink } from '@/lib/recommendations/partnerize';
import {
    compactFacts, subIdFor, wants,
    type CandidateDraft, type Network, type RecommendationsRequest, type Surface, type Trip,
} from '@/lib/recommendations/types';

/**
 * One candidate per deal that is still running, that the request wants, and that is for the trip's
 * destination. The service gathers these before the partner catalogue. So where the fallback shows
 * one offer of a kind, a deal for the place comes before the catalogue's general link (fallback.ts).
 * Like the catalogue's partners, a deal has no price: a price typed into an env var goes stale.
 */
export function dealCandidates(
    req: RecommendationsRequest,
    deals: Deal[] = config.RECOMMENDATION_DEALS,
    today: string = new Date().toISOString().slice(0, 10),
): CandidateDraft[] {
    const out: CandidateDraft[] = [];
    for (const deal of deals) {
        if (deal.ends && deal.ends < today) continue;   // runs through its last day
        if (!wants(req, deal.kind) || !isFor(deal, req.trip.destination)) continue;
        const link = dealLink(deal, req.surface);
        if (!link) continue;
        out.push({
            kind: deal.kind, source: 'partner', network: link.network, title: deal.title, brand: deal.brand,
            facts: compactFacts({ deal: true, promoCode: deal.code ? true : undefined }),
            price: null,
            target: { type: 'external', url: link.url },
            deal: { endsOn: deal.ends ?? null, code: deal.code ?? null, terms: deal.terms ?? null },
        });
    }
    return out;
}

/**
 * Where a deal's card links. A Traveloka page earns through the Traveloka camref, so it is wrapped
 * in the campaign's Partnerize link, and has none while the camref is unset. Any other link is one
 * a program issued with the tracking already in it, so it is used exactly as given.
 */
export function dealLink(deal: Deal, surface: Surface): { url: string; network: Network } | null {
    if (!isTravelokaPage(deal.url)) return { url: deal.url, network: 'direct' };
    const camref = config.TRAVELOKA_INDONESIA_CAMREF;
    return camref ? { url: partnerizeLink(camref, subIdFor(surface), deal.url), network: 'partnerize' } : null;
}

function isTravelokaPage(url: string): boolean {
    const host = new URL(url).hostname;
    return host === 'traveloka.com' || host.endsWith('.traveloka.com');
}

/**
 * A deal that names no place is for every trip. Otherwise it is for the destination's country, its
 * city by name (any case), or its airport code. The flight search page sends no country, so a deal
 * meant for it lists the city and airport code too.
 */
function isFor(deal: Deal, destination: Trip['destination']): boolean {
    if (!deal.cities && !deal.countries) return true;
    if (destination.countryCode && deal.countries?.includes(destination.countryCode)) return true;
    const city = destination.city.toLowerCase();
    return (deal.cities ?? []).some(c =>
        c.toLowerCase() === city || (destination.iata !== undefined && c.toUpperCase() === destination.iata));
}
