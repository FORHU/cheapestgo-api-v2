import {
    LOUNGE_ACCESS, LOUNGE_KINDS,
    type DropReason, type DroppedOffer, type Lounge, type LoungeAccess, type LoungeKind, type LoungePrice, type ProviderLounges,
} from '@/lib/lounges/types';

/**
 * What a lounge must be before it reaches our page, whichever provider found it: every link is an
 * https LoungePair page (so a provider cannot send a traveller anywhere else, and the app's
 * redirect page will open it), with no `ref` of anyone's (app-v2 adds ours as the visitor leaves);
 * an image is https or nothing; a price is a positive amount in a three-letter currency or nothing.
 *
 * LoungePair's hosts and pages are the ones app-v2's redirect page allows for it
 * (features/referrals/lib/partners.ts): change both together.
 */
export const LOUNGEPAIR_HOSTS: readonly string[] = ['www.loungepair.com', 'loungepair.com'];
/** Its home page, or anything under an airport's page (/at/ICN/, /at/ICN/<lounge>/). */
export const LOUNGEPAIR_PATHS = /^\/(?:$|at\/)/;

/** An airport's page on LoungePair, which deep links better than its home page. */
export function loungePairAirportUrl(airport: string): string {
    return `https://www.loungepair.com/at/${airport}/`;
}

const words = (raw: unknown): string | null =>
    typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;

function httpsUrl(raw: unknown): URL | null {
    if (typeof raw !== 'string') return null;
    try {
        const url = new URL(raw);
        return url.protocol === 'https:' && !url.username && !url.password ? url : null;
    } catch {
        return null;
    }
}

function loungePairPage(raw: unknown): string | null {
    const url = httpsUrl(raw);
    if (!url || !LOUNGEPAIR_HOSTS.includes(url.hostname) || !LOUNGEPAIR_PATHS.test(url.pathname)) return null;
    url.searchParams.delete('ref');
    return url.toString();
}

/** Why a link is not a LoungePair page, in a few words for the log. */
function linkTrouble(raw: unknown): string {
    if (typeof raw !== 'string') return 'no link';
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return 'not a URL';
    }
    if (url.protocol !== 'https:') return 'not https';
    if (url.username || url.password) return 'a login in the address';
    if (!LOUNGEPAIR_HOSTS.includes(url.hostname)) return url.hostname;
    return `another page: ${url.pathname}`;
}

function price(raw: LoungePrice | null | undefined): LoungePrice | null {
    if (!raw) return null;
    const currency = typeof raw.currency === 'string' ? raw.currency.trim().toUpperCase() : '';
    return Number.isFinite(raw.amount) && raw.amount > 0 && /^[A-Z]{3}$/.test(currency)
        ? { amount: raw.amount, currency }
        : null;
}

const kindOf = (raw: unknown): LoungeKind | null =>
    (LOUNGE_KINDS as readonly unknown[]).includes(raw) ? (raw as LoungeKind) : null;

const accessOf = (raw: unknown): LoungeAccess =>
    (LOUNGE_ACCESS as readonly unknown[]).includes(raw) ? (raw as LoungeAccess) : 'departures';

/** A provider answers in one currency (LoungeProvider), so the amounts compare as they are. */
function cheapestFirst(a: Lounge, b: Lounge): number {
    if (a.price && b.price) return a.price.amount - b.price.amount;
    if (a.price) return -1;
    if (b.price) return 1;
    return 0;
}

/**
 * A provider's lounges, cleaned: one without an id, a name, a kind we can name or a LoungePair page
 * is dropped, as is a second with the same id, each with the reason; who can get to one is
 * `departures` unless it says otherwise. The rest come back cheapest first, unpriced last.
 */
export function sortOutLounges(raw: Lounge[]): ProviderLounges {
    const seen = new Set<string>();
    const kept: Lounge[] = [];
    const dropped: DroppedOffer[] = [];
    for (const lounge of raw) {
        const id = words(lounge.id);
        const name = words(lounge.name);
        const kind = kindOf(lounge.kind);
        const url = loungePairPage(lounge.url);
        const drop = (reason: DropReason, detail: string | null = null) => dropped.push({ id, name, reason, detail });
        if (!id) drop('no_id');
        else if (!name) drop('no_name');
        else if (!kind) drop('unknown_kind', typeof lounge.kind === 'string' ? lounge.kind : null);
        else if (!url) drop('bad_link', linkTrouble(lounge.url));
        else if (seen.has(id)) drop('duplicate');
        else {
            seen.add(id);
            kept.push({
                id,
                name,
                kind,
                terminal: words(lounge.terminal),
                location: words(lounge.location),
                image: httpsUrl(lounge.image)?.toString() ?? null,
                price: price(lounge.price),
                serves: lounge.serves === 'international' || lounge.serves === 'domestic' ? lounge.serves : null,
                access: accessOf(lounge.access),
                url,
            });
        }
    }
    return { lounges: kept.sort(cheapestFirst), dropped };
}

/** The lounges `sortOutLounges` keeps. */
export function safeLounges(raw: Lounge[]): Lounge[] {
    return sortOutLounges(raw).lounges;
}
