/**
 * Staff-managed markup rules (`markup_rules`).
 *
 * The environment's markup settings in `lib/pricing.ts` stay the default. A rule replaces the
 * rate, the flat fee and the cap for the bookings it matches — a brand, a route, a sales window —
 * so with no rule enabled every price is exactly what it was before rules existed.
 *
 * The most specific matching rule wins: an airport beats a country, a route end beats none,
 * and a brand beats both brands. Between equally specific rules the most recently changed one
 * applies, so editing a rule is how staff break a tie.
 *
 * The figures a quote is priced with are stored on the quote (`hotel_prebook_quotes`) or the
 * attempt (`booking_sessions`), and checkout and capture charge from those, never from a rule
 * read again later. A rule changed mid-checkout therefore never changes what that traveller
 * was shown.
 */

import { prisma } from '@/lib/prisma';
import { FLIGHT_MARKUP_SPEC, HOTEL_MARKUP_SPEC, type MarkupSpec } from '@/lib/pricing';

export const markupProducts = ['flight', 'hotel'] as const;
export type MarkupProduct = (typeof markupProducts)[number];

export interface RouteEnd { airport?: string | null; country?: string | null }

export interface MarkupContext {
    product:      MarkupProduct;
    brand:        string;
    origin?:      RouteEnd;
    destination?: RouteEnd;
    at?:          Date;
}

export interface MarkupRule {
    id:          string;
    product:     string;
    brand:       string | null;
    origin:      string | null;
    destination: string | null;
    rate:        number;
    flatUsd:     number;
    cap:         number;
    startsAt:    Date | null;
    endsAt:      Date | null;
    enabled:     boolean;
    updatedAt:   Date;
}

export interface ResolvedMarkup { spec: MarkupSpec; ruleId: string | null }

export const defaultSpec = (product: MarkupProduct): MarkupSpec =>
    product === 'flight' ? FLIGHT_MARKUP_SPEC : HOTEL_MARKUP_SPEC;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : lo));

/** The same bounds the environment settings are held to, so a rule cannot charge more. */
export function specOf(rule: Pick<MarkupRule, 'rate' | 'flatUsd' | 'cap'>): MarkupSpec {
    return { rate: clamp(rule.rate, 0, 0.5), flat: clamp(rule.flatUsd, 0, 50), cap: clamp(rule.cap, 0, 1) };
}

/** How well one end of a route matches: 2 for the airport, 1 for its country, 0 for "any", null for a miss. */
function endScore(code: string | null, end: RouteEnd | undefined): number | null {
    if (!code) return 0;
    const upper = code.toUpperCase();
    if (upper.length === 3) return end?.airport?.toUpperCase() === upper ? 2 : null;
    return end?.country?.toUpperCase() === upper ? 1 : null;
}

/** The rule that applies to a booking, or null when the default does. Pure, for testing. */
export function matchRule(rules: readonly MarkupRule[], ctx: MarkupContext): MarkupRule | null {
    const at = (ctx.at ?? new Date()).getTime();
    let best: { rule: MarkupRule; score: number } | null = null;
    for (const rule of rules) {
        if (!rule.enabled || rule.product !== ctx.product) continue;
        if (rule.brand && rule.brand !== ctx.brand) continue;
        if (rule.startsAt && rule.startsAt.getTime() > at) continue;
        if (rule.endsAt && rule.endsAt.getTime() <= at) continue;
        const origin = endScore(rule.origin, ctx.origin);
        const destination = endScore(rule.destination, ctx.destination);
        if (origin === null || destination === null) continue;
        const score = (origin + destination) * 2 + (rule.brand ? 1 : 0);
        if (!best || score > best.score || (score === best.score && rule.updatedAt > best.rule.updatedAt)) {
            best = { rule, score };
        }
    }
    return best?.rule ?? null;
}

const toRule = (r: any): MarkupRule => ({
    id: r.id, product: r.product, brand: r.brand ?? null, origin: r.origin ?? null, destination: r.destination ?? null,
    rate: Number(r.rate), flatUsd: Number(r.flat_usd), cap: Number(r.cap),
    startsAt: r.starts_at ?? null, endsAt: r.ends_at ?? null, enabled: !!r.enabled, updatedAt: r.updated_at,
});

const TTL_MS = 30_000;
let cache: { at: number; rules: MarkupRule[] } | null = null;

/** Enabled rules, kept for half a minute: a pricing call should not cost a query each time. */
async function enabledRules(): Promise<MarkupRule[]> {
    if (cache && Date.now() - cache.at < TTL_MS) return cache.rules;
    const rows = await prisma.markup_rules.findMany({ where: { enabled: true } });
    cache = { at: Date.now(), rules: rows.map(toRule) };
    return cache.rules;
}

/** Called after staff change a rule, so this instance prices with it at once. */
export function forgetMarkupRules() { cache = null; }

/**
 * The markup for a booking. Falls back to the default when the rules cannot be read: a
 * database that cannot answer this will refuse the booking anyway, and a search page that
 * shows the default price is better than one that fails.
 */
export async function resolveMarkup(ctx: MarkupContext): Promise<ResolvedMarkup> {
    try {
        const rule = matchRule(await enabledRules(), ctx);
        return rule ? { spec: specOf(rule), ruleId: rule.id } : { spec: defaultSpec(ctx.product), ruleId: null };
    } catch (err: any) {
        console.error('[markup] rules unavailable, using the default:', err?.message);
        return { spec: defaultSpec(ctx.product), ruleId: null };
    }
}

/** The outbound journey of a Duffel offer: where the first slice starts and ends. */
export function routeOf(rawOffer: any): { origin: RouteEnd; destination: RouteEnd } {
    const slice = rawOffer?.slices?.[0];
    const end = (place: any): RouteEnd => ({
        airport: typeof place?.iata_code === 'string' ? place.iata_code : null,
        country: typeof place?.iata_country_code === 'string' ? place.iata_country_code : null,
    });
    return { origin: end(slice?.origin), destination: end(slice?.destination) };
}

/** The terms stored on a quote or attempt, or null for one priced before rules existed. */
export function storedSpec(row: { markup_rate?: unknown; markup_flat_usd?: unknown; markup_cap?: unknown } | null | undefined): MarkupSpec | null {
    if (!row || row.markup_rate == null || row.markup_flat_usd == null || row.markup_cap == null) return null;
    return specOf({ rate: Number(row.markup_rate), flatUsd: Number(row.markup_flat_usd), cap: Number(row.markup_cap) });
}
