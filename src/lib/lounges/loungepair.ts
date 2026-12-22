import { z } from 'zod';
import type { DroppedOffer, FlightKind, Lounge, LoungeAccess, LoungeKind, LoungeProvider, ProviderLounges } from '@/lib/lounges/types';

/**
 * LoungePair's Airport Discovery API (LOUNGE_PROVIDER=loungepair): everything it sells at one
 * airport that we can name (lounges, spas, sleep pods, dining, activities), mapped onto our
 * `Lounge`, with who can get to each. Server to server only: the client secret never leaves this
 * process, and neither it nor a token is ever logged. What it cannot map comes back in `dropped`, with
 * the reason (lounges.service.ts logs it).
 *
 *   POST /auth/token   client credentials for a one-hour bearer token
 *   GET  /at/{IATA}    { iata, name, city, country, lounges: Experience[] }; [] when it sells none
 *
 * Asked in USD: left to itself it prices each lounge in the lounge's own currency, and one airport
 * then mixes several (Singapore: SGD and USD), which cannot be sorted. app-v2 converts for display.
 *
 * Its terms (loungepair.com/api-terms) shape the rest: an answer may be kept 15 minutes
 * (lounges.service.ts), limits are not worked around (PAUSE_MS), and codes are not guessed at (the
 * service only asks for airports on our own list).
 */
export const LOUNGEPAIR_API = 'https://www.loungepair.com/api/v1';
const SCOPE = 'airports:read';
const CURRENCY = 'USD';
const TOKEN_TIMEOUT_MS = 4_000;
/** A token is replaced this long before it runs out, so none expires on its way there. */
const TOKEN_MARGIN_MS = 60_000;
/** How long nothing is asked after a refusal (401, 403 or 429) that does not say how long. */
export const PAUSE_MS = 60_000;

const Token = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });

const Airport = z.object({ lounges: z.array(z.unknown()) });

/** One thing LoungePair sells at an airport. Only what we use; the rest is ignored. */
const Experience = z.object({
    slug: z.string(),
    name: z.string(),
    /** LOUNGE, DINING, SPA, SLEEP, ACTIVITY. */
    type: z.string(),
    /** "Terminal 1 · Airside (after security) · International Departures": place, access, traffic. */
    location: z.string().nullish(),
    image: z.string().nullish(),
    /** One entry per audience: ALL, or ADULT with children priced apart. */
    fromPrice: z.array(z.object({ amount: z.number(), currency: z.string(), audience: z.string() })).nullish(),
    url: z.string(),
});
type Experience = z.infer<typeof Experience>;

export class LoungePairProvider implements LoungeProvider {
    readonly partner = 'loungepair' as const;
    readonly mode = 'live' as const;

    private token: { value: string; expiresAt: number } | null = null;
    private tokenOnItsWay: Promise<string> | null = null;
    private pausedUntil = 0;

    constructor(private readonly credentials: { clientId: string; clientSecret: string }) {}

    async airportLounges(airport: string, signal: AbortSignal): Promise<ProviderLounges> {
        if (Date.now() < this.pausedUntil) throw new Error('LoungePair refused us a moment ago; not asking yet');

        let token = await this.accessToken();
        let res = await this.ask(airport, token, signal);
        if (res.status === 401) {
            // The token was withdrawn before its hour was up: one more try, with a new one.
            if (this.token?.value === token) this.token = null;
            token = await this.accessToken();
            res = await this.ask(airport, token, signal);
        }
        if (!res.ok) this.refused(`/at/${airport}`, res);

        const { lounges: entries } = Airport.parse(await res.json());
        const lounges: Lounge[] = [];
        const dropped: DroppedOffer[] = [];
        for (const entry of entries) {
            const parsed = Experience.safeParse(entry);
            if (!parsed.success) {
                dropped.push({ ...namedIn(entry), reason: 'unreadable', detail: parsed.error.issues.map(i => i.path.join('.')).join(', ') });
                continue;
            }
            const lounge = toLounge(parsed.data);
            if (lounge) lounges.push(lounge);
            else dropped.push({ id: parsed.data.slug, name: parsed.data.name, reason: 'unknown_kind', detail: parsed.data.type });
        }
        return { lounges, dropped };
    }

    /** When LoungePair last refused us (401, 403, 429), the time it may be asked again; null when it may be now. */
    pausedUntilDate(): Date | null {
        return Date.now() < this.pausedUntil ? new Date(this.pausedUntil) : null;
    }

    private ask(airport: string, token: string, signal: AbortSignal): Promise<Response> {
        return fetch(`${LOUNGEPAIR_API}/at/${airport}?currency=${CURRENCY}`, {
            headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
            signal,
        });
    }

    /** The bearer token, kept until just before it runs out; airports asked at once share one call. */
    private accessToken(): Promise<string> {
        if (this.token && Date.now() < this.token.expiresAt - TOKEN_MARGIN_MS) return Promise.resolve(this.token.value);
        this.tokenOnItsWay ??= this.newToken().finally(() => { this.tokenOnItsWay = null; });
        return this.tokenOnItsWay;
    }

    private async newToken(): Promise<string> {
        const res = await fetch(`${LOUNGEPAIR_API}/auth/token`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                client_id: this.credentials.clientId,
                client_secret: this.credentials.clientSecret,
                grant_type: 'client_credentials',
                scope: SCOPE,
            }),
            // Its own deadline, not the caller's: several airports may be waiting for this one.
            signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        });
        if (!res.ok) this.refused('/auth/token', res);
        const { access_token, expires_in } = Token.parse(await res.json());
        this.token = { value: access_token, expiresAt: Date.now() + expires_in * 1000 };
        return access_token;
    }

    /** Refused credentials or a spent rate limit: ask nothing for a while, then fail as any error does. */
    private refused(what: string, res: Response): never {
        if ([401, 403, 429].includes(res.status)) {
            const seconds = Number(res.headers.get('retry-after'));
            this.pausedUntil = Date.now() + (seconds > 0 ? seconds * 1000 : PAUSE_MS);
        }
        throw new Error(`LoungePair ${what} answered ${res.status}`);
    }
}

/** LoungePair's types, as ours. Anything else it sells is left out: we cannot name it on a page. */
const KINDS = new Map<string, LoungeKind>([
    ['LOUNGE', 'lounge'], ['SPA', 'spa'], ['SLEEP', 'sleep'], ['DINING', 'dining'], ['ACTIVITY', 'activity'],
]);

/** The slug and name of an entry we could not read, when it has them as words. */
function namedIn(entry: unknown): Pick<DroppedOffer, 'id' | 'name'> {
    const fields = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
    return { id: text(fields.slug), name: text(fields.name) };
}

/** What LoungePair sells there, as ours, with who can get to it; null for a kind we cannot name. */
function toLounge(raw: Experience): Lounge | null {
    const kind = KINDS.get(raw.type);
    if (!kind) return null;
    const parts = (raw.location ?? '').split(' · ').map(p => p.trim()).filter(Boolean);
    const traffic = parts[parts.length - 1] ?? '';
    return {
        id: raw.slug,
        name: raw.name,
        kind,
        terminal: parts.length > 1 ? parts[0] : null,
        location: (parts.length > 1 ? parts.slice(1) : parts).join(' · ') || null,
        image: raw.image ?? null,
        price: adultPrice(raw),
        serves: servesOnly(traffic),
        access: accessFrom(traffic),
        url: raw.url,
    };
}

/** "International Departures" and "Domestic Departures" are one kind only; "Departures" is either. */
function servesOnly(traffic: string): FlightKind | null {
    const international = /\binternational\b/i.test(traffic);
    const domestic = /\bdomestic\b/i.test(traffic);
    if (international === domestic) return null;
    return international ? 'international' : 'domestic';
}

/** "Departures & Arrivals" is both; "Arrivals" or "International Arrivals" only arrivals; anything else departures. */
function accessFrom(traffic: string): LoungeAccess {
    const arrivals = /\barrivals?\b/i.test(traffic);
    const departures = /\bdepartures?\b/i.test(traffic);
    if (arrivals && departures) return 'both';
    return arrivals ? 'arrivals' : 'departures';
}

/** The cheapest pass an adult can buy, in the currency asked for. */
function adultPrice(raw: Experience): Lounge['price'] {
    const amounts = (raw.fromPrice ?? [])
        .filter(p => (p.audience === 'ALL' || p.audience === 'ADULT') && p.currency === CURRENCY)
        .map(p => p.amount);
    return amounts.length > 0 ? { amount: Math.min(...amounts), currency: CURRENCY } : null;
}
