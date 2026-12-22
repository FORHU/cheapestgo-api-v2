import { supplierFetch, supplierJson } from '@/lib/observability/suppliers';
/**
 * Duffel API client.
 *
 * Wraps raw HTTP calls to https://api.duffel.com.
 * All callers import from here so the token and version header are managed
 * in one place. No SDK dependency — pure fetch.
 */

import { config } from '@/config';
import { FlightResult, FlightSearchParams } from '@/types/flights';
import { BACKGROUND_SEARCH_GAP_MS, PROVIDER_ATTEMPT_TIMEOUT_MS, PROVIDER_RETRY_BACKOFF_MS } from '@/lib/flights/searchBudget';
import { sameItineraryOffers } from '@/lib/flights/offerItineraryMatch';

import { isOfferGoneError } from '@/lib/flights/duffelErrors';
export { isOfferGoneError };

const DUFFEL_BASE = 'https://api.duffel.com';
const DUFFEL_VERSION = 'v2';
// The ladder is sized in searchBudget so the orchestrator ceiling and the browser abort are
// derived from it rather than guessed alongside it. One retry, not two: a second only starts
// after 26 seconds have already gone, and nothing it returns arrives while anyone is watching.
const MAX_RETRIES = PROVIDER_RETRY_BACKOFF_MS.length;
let searchLimitedUntil = 0;

/**
 * When the next background search may go out. See BACKGROUND_SEARCH_GAP_MS.
 *
 * Written before the wait rather than after it, so concurrent background callers queue behind
 * one another instead of all reading the same free slot and firing together — which is the
 * burst this exists to prevent, and what a naive `lastSearchAt` check would allow.
 */
let backgroundGateUntil = 0;

/** Interactive by default: a caller that says nothing is a traveller waiting on a page. */
export type SearchIntent = 'interactive' | 'background';

async function waitForBackgroundSlot() {
    const now  = Date.now();
    const wait = Math.max(0, backgroundGateUntil - now);
    backgroundGateUntil = Math.max(now, backgroundGateUntil) + BACKGROUND_SEARCH_GAP_MS;
    if (wait > 0) await sleep(wait);
}

function searchRetryTime(headers: Headers, now: number) {
    const retry = headers.get('retry-after')?.trim();
    if (retry) {
        const until = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
        if (Number.isSafeInteger(until) && until >= now) return until;
    }
    const reset = headers.get('ratelimit-reset')?.trim();
    if (reset) {
        // Providers use both relative seconds and absolute reset timestamps.
        let until: number;
        if (/^\d{1,9}$/.test(reset)) until = now + Number(reset) * 1000;
        else if (/^\d{10}$/.test(reset)) until = Number(reset) * 1000;
        else if (/^\d{13}$/.test(reset)) until = Number(reset);
        else until = Date.parse(reset);
        if (Number.isSafeInteger(until) && until > now) return until;
    }
    // Give a missing or unusable hint one second of breathing room between search bursts.
    return now + 1000;
}

// ─── Header factory ───────────────────────────────────────────────────────────

export function duffelHeaders(idempotencyKey?: string): Record<string, string> {
    const token = config.DUFFEL_ACCESS_TOKEN;
    if (!token) throw new Error('DUFFEL_ACCESS_TOKEN not configured');
    const h: Record<string, string> = {
        'Authorization': `Bearer ${token}`,
        'Duffel-Version': DUFFEL_VERSION,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
    };
    if (idempotencyKey) h['Idempotency-Key'] = idempotencyKey;
    return h;
}

export function getDuffelToken(): string {
    const token = config.DUFFEL_ACCESS_TOKEN;
    if (!token) throw new Error('DUFFEL_ACCESS_TOKEN not configured');
    return token;
}

// ─── Offer search ─────────────────────────────────────────────────────────────

/**
 * The provider tried and could not answer — a 429, a 5xx, a timeout, an unreachable host.
 * Distinct from an empty offer list, which is a real answer about the route. The
 * orchestrator turns this into a named `failedProviders` entry so the results page can
 * offer a retry instead of telling the traveller "No flights found" over an outage.
 */
export class DuffelSearchError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'DuffelSearchError';
    }
}

export async function searchDuffel(params: FlightSearchParams, intent: SearchIntent = 'interactive'): Promise<FlightResult[]> {
    const token = config.DUFFEL_ACCESS_TOKEN;
    if (!token) {
        console.warn('[Duffel] DUFFEL_ACCESS_TOKEN missing — skipping');
        return [];
    }

    // Reject past dates before hitting Duffel (prevents 422)
    const todayUTC = new Date().toISOString().slice(0, 10);
    if (params.departureDate < todayUTC) {
        console.warn(`[Duffel] Skipping — departure_date ${params.departureDate} is in the past`);
        return [];
    }
    if (params.returnDate && params.returnDate < params.departureDate) {
        console.warn(`[Duffel] Skipping — returnDate before departureDate`);
        return [];
    }

    const passengers = [
        ...Array(params.adults).fill({ type: 'adult' }),
        ...Array(params.children).fill({ type: 'child' }),
        ...Array(params.infants).fill({ type: 'infant_without_seat' }),
    ];

    const slices: { origin: string; destination: string; departure_date: string }[] = [
        { origin: params.origin, destination: params.destination, departure_date: params.departureDate },
    ];
    if (params.returnDate) {
        slices.push({ origin: params.destination, destination: params.origin, departure_date: params.returnDate });
    }

    const body = {
        data: {
            slices,
            passengers,
            cabin_class: params.cabinClass === 'premium_economy' ? 'premium_economy'
                : params.cabinClass === 'business' ? 'business'
                    : params.cabinClass === 'first' ? 'first'
                        : 'economy',
            return_offers: true,
        },
    };

    const startMs = Date.now();
    let lastStatus = 0;
    let lastErrMsg = '';

    // The cooldown is a background concern, not a traveller's.
    //
    // It exists so a scheduled job stops hammering a limit it has already hit. Applying it to
    // someone waiting on a results page only converts a request that might have succeeded into
    // one that certainly did not: the limit is a window that refills continuously, and the cost
    // of being wrong is a 429 they would have received anyway, a few hundred milliseconds later.
    // On 2026-12-18 four real searches were refused here in the sixty seconds after a cron job
    // tripped it, and the next one to actually reach Duffel came back with 94 offers.
    if (intent === 'background') {
        if (Date.now() < searchLimitedUntil) {
            throw new DuffelSearchError('Duffel searches are temporarily rate limited', 429);
        }
        await waitForBackgroundSlot();
    }

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
            const res = await supplierFetch('duffel', 'search', `${DUFFEL_BASE}/air/offer_requests`, {
                method: 'POST',
                headers: duffelHeaders(),
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(PROVIDER_ATTEMPT_TIMEOUT_MS),
            });
            lastStatus = res.status;

            if (!res.ok) {
                if (res.status === 429) searchLimitedUntil = Math.max(searchLimitedUntil, searchRetryTime(res.headers, Date.now()));
                const errData: any = await (supplierJson(res) as Promise<any>).catch(() => ({}));
                const errMsg = `Duffel ${res.status}: ${JSON.stringify(errData)}`;

                lastErrMsg = errMsg;

                // 429 is an account-level rate limit; retrying immediately just generates
                // more of them, so it never retries. Any other 5xx gets the ladder.
                if (res.status >= 500 && attempt < MAX_RETRIES) {
                    await sleep(PROVIDER_RETRY_BACKOFF_MS[attempt]);
                    continue;
                }

                if (res.status === 429) {
                    console.warn(`[Duffel] Rate limited (429). Retry-After: ${res.headers.get('Retry-After') ?? 'unknown'}s — not attempted further.`);
                } else {
                    console.error(`[Duffel] search error (${res.status}):`, errMsg);
                }
                break;
            }

            const json: any = await supplierJson(res);
            const offers: any[] = json.data?.offers ?? [];
            const durationMs = Date.now() - startMs;
            console.log(`[Duffel] ${offers.length} offers in ${durationMs}ms`);
            return offers.map(o => parseDuffelOffer(o, params.cabinClass));

        } catch (err: any) {
            lastErrMsg = err.message;
            const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError';
            if (isTimeout && attempt < MAX_RETRIES) {
                await sleep(PROVIDER_RETRY_BACKOFF_MS[attempt]);
                continue;
            }
            console.error('[Duffel] search failed:', err.message);
            break;
        }
    }

    // Reached only when every attempt failed. Throwing — rather than returning [] — is what
    // lets the orchestrator name Duffel in `failedProviders`, so the page offers a retry
    // instead of telling the traveller there are no flights on the route.
    console.error(`[Duffel] Giving up after ${MAX_RETRIES} retr${MAX_RETRIES === 1 ? 'y' : 'ies'}. Last status: ${lastStatus}`);
    throw new DuffelSearchError(
        `Duffel search failed${lastStatus ? ` (HTTP ${lastStatus})` : ''}: ${lastErrMsg || 'no response'}`,
        lastStatus || undefined,
    );
}

// ─── Balance check ────────────────────────────────────────────────────────────

export interface BalanceEntry { currency: string; available: number; }
let _balanceCache: { balances: BalanceEntry[]; fetchedAt: number } | null = null;
const BALANCE_CACHE_TTL_MS = 5 * 60 * 1000;

export async function getDuffelBalances(token: string, forceRefresh = false, signal?: AbortSignal): Promise<BalanceEntry[]> {
    const now = Date.now();
    if (!forceRefresh && _balanceCache && now - _balanceCache.fetchedAt < BALANCE_CACHE_TTL_MS) {
        return _balanceCache.balances;
    }
    const res = await supplierFetch('duffel', 'lookup', `${DUFFEL_BASE}/air/payments/balances`, {
        signal,
        headers: { 'Authorization': `Bearer ${token}`, 'Duffel-Version': DUFFEL_VERSION },
    });
    if (!res.ok) throw new Error(`Duffel balance fetch failed: ${res.status}`);
    const json: any = await supplierJson(res);
    const balances: BalanceEntry[] = (json.data ?? []).map((b: any) => ({
        currency: b.currency as string,
        available: parseFloat(b.available),
    }));
    _balanceCache = { balances, fetchedAt: now };
    return balances;
}

export function getAvailableBalance(balances: BalanceEntry[], currency: string): number {
    return balances.find(b => b.currency.toUpperCase() === currency.toUpperCase())?.available ?? 0;
}

// ─── Available services (bags) ────────────────────────────────────────────────

export async function getDuffelAvailableServices(offerId: string): Promise<any[]> {
    const res = await supplierFetch('duffel', 'lookup',
        `${DUFFEL_BASE}/air/offers/${encodeURIComponent(offerId)}/available_services`,
        { headers: duffelHeaders() },
    );
    if (!res.ok) {
        const err: any = await (supplierJson(res) as Promise<any>).catch(() => ({}));
        throw Object.assign(new Error(err?.errors?.[0]?.message ?? `Duffel services ${res.status}`), { status: res.status });
    }
    const json: any = await supplierJson(res);
    return json.data ?? [];
}

// ─── Seat maps ────────────────────────────────────────────────────────────────

export async function getDuffelSeatMaps(offerId: string): Promise<any[]> {
    const res = await supplierFetch('duffel', 'lookup',
        `${DUFFEL_BASE}/air/seat_maps?offer_id=${encodeURIComponent(offerId)}`,
        { headers: duffelHeaders() },
    );
    if (!res.ok) {
        const err: any = await (supplierJson(res) as Promise<any>).catch(() => ({}));
        throw Object.assign(
            new Error(err?.errors?.[0]?.message ?? `Duffel seat map ${res.status}`),
            { status: res.status },
        );
    }
    const json: any = await supplierJson(res);
    return json.data ?? [];
}

// ─── Offer refresh ────────────────────────────────────────────────────────────

/**
 * One offer, by id, straight from Duffel.
 *
 * The offer is the only place the things an order needs actually live: the passenger ids
 * an order must refer to come from the offer request, and `payments` has to match
 * `total_amount` and `total_currency` exactly or the order is rejected. A browser cannot
 * be the source of any of that — and an offer lasts about thirty minutes, which is
 * shorter than some checkouts. Duffel's own guidance is to fetch it again when the
 * traveller is ready to book.
 *
 * Distinct from `refreshDuffelOffer`, which runs a whole new offer_request to find
 * *alternatives* when this one has expired. This asks about the offer in hand.
 */
export async function getDuffelOffer(offerId: string, options: { withServices?: boolean } = {}): Promise<any | null> {
    // Seats and bags are priced from `available_services`, which Duffel leaves out unless asked.
    const query = options.withServices ? '?return_available_services=true' : '';
    const res = await supplierFetch('duffel', 'quote', `${DUFFEL_BASE}/air/offers/${encodeURIComponent(offerId)}${query}`, {
        headers: duffelHeaders(),
        signal: AbortSignal.timeout(12000),
    });
    // Gone or never existed. The caller decides whether that is fatal or a cue to
    // re-search — it is not this function's call to make.
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok) {
        const err: any = await (supplierJson(res) as Promise<any>).catch(() => ({}));
        throw new Error(err?.errors?.[0]?.message ?? `offer fetch failed ${res.status}`);
    }
    const json: any = await supplierJson(res);
    return json.data ?? null;
}

export async function refreshDuffelOffer(rawOffer: any): Promise<any[]> {
    const slices = (rawOffer.slices ?? []).map((slice: any) => {
        const firstSeg = slice.segments[0];
        return {
            origin: firstSeg.origin.iata_code,
            destination: slice.segments[slice.segments.length - 1].destination.iata_code,
            departure_date: firstSeg.departing_at.slice(0, 10),
        };
    });

    const passengers = (rawOffer.passengers ?? []).map((p: any) => ({ type: p.type ?? 'adult' }));
    if (passengers.length === 0) passengers.push({ type: 'adult' });

    const cabinClass: string = rawOffer.slices[0]?.segments[0]?.passengers?.[0]?.cabin_class ?? 'economy';

    const res = await supplierFetch('duffel', 'search', `${DUFFEL_BASE}/air/offer_requests`, {
        method: 'POST',
        headers: duffelHeaders(),
        body: JSON.stringify({ data: { slices, passengers, cabin_class: cabinClass, return_offers: true } }),
        signal: AbortSignal.timeout(12000),
    });

    if (!res.ok) {
        const err: any = await (supplierJson(res) as Promise<any>).catch(() => ({}));
        throw new Error(err?.errors?.[0]?.message ?? `offer_request failed ${res.status}`);
    }

    const json: any = await supplierJson(res);
    return json.data?.offers ?? [];
}

// ─── Order placement ──────────────────────────────────────────────────────────

/**
 * How long to wait on POST /air/orders before giving up.
 *
 * 130s is Duffel's documented client-timeout floor for order creation, not a generous
 * margin. **Aborting does not cancel the order** — Duffel completes the airline booking
 * regardless — so a shorter bound does not save the traveller from a slow airline, it just
 * hides a real, paid PNR from this system: the traveller is told the booking failed, the
 * balance is debited, and nothing links the two. This was 45s.
 */
export const ORDER_CREATE_TIMEOUT_MS = 130_000;

export interface PlaceDuffelOrderParams {
    rawOffer: any;
    passengers: any[];
    total: string;
    currency: string;
    seatServiceIds?: string[];
    bagServiceIds?: string[];
    confirmedPrice?: number;
    priceTolerance: number;
    idempotencyKey: string;
    refreshPoolSize?: number;
    orderTimeoutMs?: number;
}

export type PlaceDuffelOrderResult =
    | { kind: 'success'; order: any; finalTotal: string; finalCurrency: string; usedOffer: any }
    | { kind: 'price_changed'; oldPrice: number; newPrice: number; currency: string }
    | { kind: 'offer_replaced'; newOfferId: string; newOffer: any }
    | { kind: 'error'; status: number; data: any; timedOut?: boolean };

export async function placeDuffelOrder(params: PlaceDuffelOrderParams): Promise<PlaceDuffelOrderResult> {
    // The mirror of HOTEL_BOOKING_ENABLED, which hotels have had since 2026-11-04 and flights
    // never did. Duffel is live in any environment holding a `duffel_live_` token — there is no
    // sandbox unless the token itself says so — and NODE_ENV cannot tell environments apart,
    // because the Dockerfile and the deploy both write NODE_ENV=production. So a non-production
    // deployment reachable from the internet can buy a real ticket on the agency's balance, and
    // on 2026-11-18 production was in exactly that state: test Stripe, live Duffel, no switch.
    //
    // Here rather than in the lifecycle because this is the only function that creates an order:
    // a guard above it is one the next caller can be written around.
    //
    // 403 rather than a 5xx, deliberately. The lifecycle treats an error as definitive only when
    // `!timedOut && status < 500`; anything else means "the airline may have taken it", which
    // keeps the payment hold and parks the session in NEEDS_REVIEW. A refusal we chose is not an
    // unknown outcome, so it belongs on the definitive path — hold released, and the traveller
    // told they were not charged.
    //
    // Unset books normally, so no environment changes behaviour until somebody sets it.
    if (process.env.FLIGHT_BOOKING_ENABLED === 'false') {
        return {
            kind: 'error',
            status: 403,
            timedOut: false,
            data: { errors: [{ message: 'Flight booking is switched off in this environment.' }] },
        };
    }
    const {
        rawOffer, seatServiceIds, bagServiceIds, confirmedPrice,
        priceTolerance, idempotencyKey, refreshPoolSize = 3,
        orderTimeoutMs = ORDER_CREATE_TIMEOUT_MS,
    } = params;

    const token = getDuffelToken();

    const getHdrs = (key: string) => ({
        'Authorization': `Bearer ${token}`,
        'Duffel-Version': DUFFEL_VERSION,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
    });

    const buildOrderBody = (offerId: string, paxList: any[], total: string, currency: string, includeServices: boolean) => ({
        type: 'instant',
        selected_offers: [offerId],
        passengers: paxList,
        payments: [{ type: 'balance', amount: total, currency }],
        ...(includeServices && (seatServiceIds?.length || bagServiceIds?.length)
            ? { services: [...(seatServiceIds ?? []), ...(bagServiceIds ?? [])].map(id => ({ id, quantity: 1 })) }
            : {}),
    });

    interface TryResult {
        isPriceChangedError: boolean; isOfferUnavailable: boolean;
        /** No answer came back — timed out, or the connection died; the order may still exist at Duffel. */
        timedOut?: boolean;
        oldPrice?: number; newPrice?: number; newCurrency?: string;
        res?: Response; data?: any; finalTotal?: string; finalCurrency?: string;
    }

    /**
     * An order request that went out and got no answer we can read. It may well have become an
     * order, so whoever handles this has to look for it (findOrderFromTimedOutAttempt) — never
     * read it as a refusal, which releases the money, or as a gone offer, which orders again.
     */
    const unanswered = (total: string, currency: string): TryResult => ({
        isPriceChangedError: false, isOfferUnavailable: false, timedOut: true,
        res: new Response(null, { status: 504 }),
        data: { errors: [{ code: 'timeout', message: 'Airline booking system timed out. Please try again.' }] },
        finalTotal: total, finalCurrency: currency,
    });

    const tryPlaceOrder = async (
        offerId: string, paxList: any[], total: string, currency: string,
        includeServices: boolean, key: string,
    ): Promise<TryResult> => {
        let currentTotal = total;
        let currentCurrency = currency;

        const ctrl = new AbortController();
        const tmo = setTimeout(() => ctrl.abort(), orderTimeoutMs);

        let res: Response;
        let data: any;
        try {
            res = await supplierFetch('duffel', 'book', `${DUFFEL_BASE}/air/orders`, {
                method: 'POST',
                headers: getHdrs(key),
                body: JSON.stringify({ data: buildOrderBody(offerId, paxList, currentTotal, currentCurrency, includeServices) }),
                signal: ctrl.signal,
            });
            data = await supplierJson(res);
        } catch (fetchErr: any) {
            // Aborted by our timeout, or the connection died after the request went out: the
            // request is gone, the order may well not be.
            clearTimeout(tmo);
            console.error(`[Duffel] order request for ${offerId} got no answer: ${fetchErr?.message}`);
            return unanswered(currentTotal, currentCurrency);
        }
        clearTimeout(tmo);

        if (res.status === 422 && isOfferGoneError(data)) {
            return { isPriceChangedError: false, isOfferUnavailable: true };
        }

        let internalAttempts = 0;
        while (res.status === 422 && data?.errors?.[0]?.code === 'price_changed' && internalAttempts < 2) {
            internalAttempts++;
            const currentId = data?.errors?.[0]?.source?.offer_id ?? offerId;
            console.warn(`[Duffel] 422 price_changed on ${currentId} (attempt ${internalAttempts}) — Price Action`);

            const pricCtrl = new AbortController();
            const pricTmo = setTimeout(() => pricCtrl.abort(), 10_000);
            let liveRes: Response;
            let liveData: any;
            try {
                liveRes = await supplierFetch('duffel', 'quote', `${DUFFEL_BASE}/air/offers/${currentId}/actions/price`, {
                    method: 'POST',
                    headers: getHdrs(crypto.randomUUID()),
                    body: JSON.stringify({ data: {} }),
                    signal: pricCtrl.signal,
                });
                liveData = await supplierJson(liveRes);
            } catch (e: any) {
                clearTimeout(pricTmo);
                console.error(`[Duffel] Price Action failed: ${e.message}`);
                break;
            }
            clearTimeout(pricTmo);

            if (!liveRes.ok || !liveData?.data) break;

            const pricedOffer = liveData.data;
            const availableSvcs: any[] = pricedOffer.available_services ?? [];
            let newSeatExtra = 0;
            let newBagExtra = 0;
            if (includeServices) {
                for (const id of (seatServiceIds ?? [])) {
                    const svc = availableSvcs.find((s: any) => s.id === id);
                    if (svc) newSeatExtra += parseFloat(svc.total_amount ?? '0');
                }
                for (const id of (bagServiceIds ?? [])) {
                    const svc = availableSvcs.find((s: any) => s.id === id);
                    if (svc) newBagExtra += parseFloat(svc.total_amount ?? '0');
                }
            }

            const freshBase = parseFloat(pricedOffer.total_amount ?? '0');
            const newTotalNum = freshBase + newSeatExtra + newBagExtra;
            const oldTotalNum = parseFloat(currentTotal);
            const priceDelta = Math.abs(newTotalNum - oldTotalNum);
            const priceAlreadyConfirmed = confirmedPrice !== undefined && newTotalNum <= confirmedPrice + priceTolerance;
            currentCurrency = pricedOffer.total_currency ?? currentCurrency;

            if (priceDelta > priceTolerance && !priceAlreadyConfirmed) {
                return { isPriceChangedError: true, isOfferUnavailable: false, oldPrice: oldTotalNum, newPrice: newTotalNum, newCurrency: currentCurrency };
            }

            currentTotal = newTotalNum.toFixed(2);
            const retCtrl = new AbortController();
            const retTmo = setTimeout(() => retCtrl.abort(), orderTimeoutMs);
            try {
                res = await supplierFetch('duffel', 'book', `${DUFFEL_BASE}/air/orders`, {
                    method: 'POST',
                    headers: getHdrs(crypto.randomUUID()),
                    body: JSON.stringify({ data: buildOrderBody(pricedOffer.id, paxList, currentTotal, currentCurrency, includeServices) }),
                    signal: retCtrl.signal,
                });
                data = await supplierJson(res);
            } catch (e: any) {
                // The re-priced order went out and nothing came back. Stopping here used to
                // hand back the first attempt's 422, which reads as an expired offer: the
                // flight was ordered again from a fresh search, or the hold released, while
                // this order may exist.
                clearTimeout(retTmo);
                console.error(`[Duffel] price_changed retry got no answer: ${e.message}`);
                return unanswered(currentTotal, currentCurrency);
            }
            clearTimeout(retTmo);
            if (res.ok) break;
        }

        return { isPriceChangedError: false, isOfferUnavailable: false, res, data, finalTotal: currentTotal, finalCurrency: currentCurrency };
    };

    // Attempt 1
    const attempt1 = await tryPlaceOrder(rawOffer.id, params.passengers, params.total, params.currency, true, idempotencyKey);
    if (attempt1.isPriceChangedError) {
        return { kind: 'price_changed', oldPrice: attempt1.oldPrice!, newPrice: attempt1.newPrice!, currency: attempt1.newCurrency ?? params.currency };
    }
    if (!attempt1.isOfferUnavailable && attempt1.res?.ok) {
        return { kind: 'success', order: attempt1.data.data, finalTotal: attempt1.finalTotal!, finalCurrency: attempt1.finalCurrency!, usedOffer: rawOffer };
    }
    // Searching the flight again is for an offer that is gone, or a price change the Price Action
    // could not settle — both are answered by a current offer for the same flight. Any other 422
    // is the airline refusing this order, and searching again would only re-ask it (BUG-2).
    const refreshable = attempt1.isOfferUnavailable
        || (attempt1.res?.status === 422
            && (isOfferGoneError(attempt1.data) || attempt1.data?.errors?.[0]?.code === 'price_changed'));
    if (!refreshable && attempt1.res) {
        // `timedOut` travels with the failure because aborting the request does not cancel
        // the order: the caller has to go looking for it before telling anyone it failed.
        return { kind: 'error', status: attempt1.res.status, data: attempt1.data, timedOut: attempt1.timedOut };
    }

    // Auto-refresh: offer expired
    console.warn('[Duffel] offer expired — rebuilding offer_request');
    try {
        const slices: any[] = (rawOffer.slices ?? []).map((sl: any) => {
            const origin = sl.origin?.iata_code ?? sl.segments?.[0]?.origin?.iata_code;
            const destination = sl.destination?.iata_code ?? sl.segments?.[sl.segments.length - 1]?.destination?.iata_code;
            const departure_date = sl.departure_date ?? sl.segments?.[0]?.departing_at?.slice(0, 10);
            return { origin, destination, departure_date };
        }).filter((s: any) => s.origin && s.destination && s.departure_date);

        if (slices.length === 0) return { kind: 'error', status: 422, data: attempt1.data };

        const paxTypes: any[] = (rawOffer.passengers ?? []).map((p: any) => ({ type: p.type ?? 'adult' }));
        const cabinClass: string = rawOffer.cabin_class
            ?? rawOffer.slices?.[0]?.segments?.[0]?.passengers?.[0]?.cabin_class_marketing_name?.toLowerCase()
            ?? 'economy';

        const orRes = await supplierFetch('duffel', 'search', `${DUFFEL_BASE}/air/offer_requests?return_offers=true`, {
            method: 'POST',
            headers: getHdrs(crypto.randomUUID()),
            body: JSON.stringify({ data: { slices, passengers: paxTypes, cabin_class: cabinClass } }),
        });
        const orData: any = await supplierJson(orRes);
        if (!orRes.ok) return { kind: 'error', status: 422, data: attempt1.data };

        let offers: any[] = orData.data?.offers ?? [];
        if (offers.length === 0 && orData.data?.id) {
            const offersRes = await supplierFetch('duffel', 'search', `${DUFFEL_BASE}/air/offers?offer_request_id=${orData.data.id}&limit=50`, { headers: getHdrs(crypto.randomUUID()) });
            const offersData: any = await supplierJson(offersRes);
            offers = offersData.data ?? [];
        }
        if (offers.length === 0) return { kind: 'error', status: 422, data: attempt1.data };

        const targetTotal = parseFloat(rawOffer.total_amount ?? '0');

        // Only offers for the SAME journey — marketing carrier, flight number and departure
        // instant, segment by segment. This used to take the validating carrier's offers (or,
        // failing that, every offer on the route) and sort them by how close the price was.
        // Price proximity is not identity: a 06:00 and a 22:00 departure on one airline at one
        // fare are interchangeable to that sort, so a traveller could be ticketed sixteen hours
        // from the flight they chose without being asked — and flight_segments would still
        // record the one they picked. Cheapest first within the true matches, which are by
        // definition the same product.
        const sortedPool = sameItineraryOffers(rawOffer, offers);
        console.warn(`[Duffel] refresh pool: ${offers.length} offer(s), ${sortedPool.length} match the selected itinerary exactly`);

        // Nothing that is actually this flight. Substituting a different one is not a
        // recovery; report it unavailable and let the traveller choose.
        if (sortedPool.length === 0) return { kind: 'error', status: 422, data: attempt1.data };

        const hadAncillaries = (seatServiceIds?.length ?? 0) > 0 || (bagServiceIds?.length ?? 0) > 0;
        const maxAttempts = Math.min(sortedPool.length, refreshPoolSize);

        for (let i = 0; i < maxAttempts; i++) {
            const freshOffer = sortedPool[i];
            const freshBaseTotal = parseFloat(freshOffer.total_amount ?? '0');
            const priceDelta = Math.abs(freshBaseTotal - targetTotal);
            const priceAlreadyConfirmed = confirmedPrice !== undefined && freshBaseTotal <= confirmedPrice + priceTolerance;

            if (priceDelta > priceTolerance && !priceAlreadyConfirmed) {
                return { kind: 'price_changed', oldPrice: targetTotal, newPrice: freshBaseTotal, currency: freshOffer.total_currency ?? params.currency };
            }

            if (hadAncillaries) {
                return { kind: 'offer_replaced', newOfferId: freshOffer.id, newOffer: freshOffer };
            }

            const freshPaxTemplates: any[] = freshOffer.passengers ?? [];
            const freshIdOf = (idx: number, fallback: string) => freshPaxTemplates[idx]?.id ?? fallback;
            const refreshedPassengers = params.passengers.map((pax: any, idx: number) => {
                const refreshed = { ...pax, id: freshIdOf(idx, pax.id) };
                // An adult's `infant_passenger_id` names a passenger of the offer being left;
                // on the fresh one it has to name that same infant's new id.
                if (pax.infant_passenger_id) {
                    const infantIdx = params.passengers.findIndex((p: any) => p.id === pax.infant_passenger_id);
                    refreshed.infant_passenger_id = infantIdx >= 0
                        ? freshIdOf(infantIdx, pax.infant_passenger_id)
                        : pax.infant_passenger_id;
                }
                return refreshed;
            });

            const attempt2 = await tryPlaceOrder(freshOffer.id, refreshedPassengers, freshBaseTotal.toFixed(2), freshOffer.total_currency, false, crypto.randomUUID());

            if (attempt2.res?.status && attempt2.res.status >= 500) return { kind: 'error', status: attempt2.res.status, data: attempt2.data, timedOut: attempt2.timedOut };
            if (attempt2.isOfferUnavailable) continue;
            if (attempt2.isPriceChangedError) return { kind: 'price_changed', oldPrice: attempt2.oldPrice!, newPrice: attempt2.newPrice!, currency: attempt2.newCurrency ?? params.currency };
            if (attempt2.res?.ok) return { kind: 'success', order: attempt2.data.data, finalTotal: attempt2.finalTotal!, finalCurrency: attempt2.finalCurrency!, usedOffer: freshOffer };
            return { kind: 'error', status: attempt2.res?.status ?? 422, data: attempt2.data };
        }

        return { kind: 'error', status: 422, data: attempt1.data };
    } catch (err: any) {
        console.error('[Duffel] auto-refresh failed:', err.message);
        return { kind: 'error', status: 422, data: attempt1.data };
    }
}

// ─── Cancellation ─────────────────────────────────────────────────────────────

export async function createDuffelCancellationQuote(orderId: string): Promise<any> {
    const res = await supplierFetch('duffel', 'cancel', `${DUFFEL_BASE}/air/order_cancellations`, {
        method: 'POST',
        headers: duffelHeaders(),
        body: JSON.stringify({ data: { order_id: orderId } }),
        signal: AbortSignal.timeout(12_000),
    });
    const data: any = await supplierJson(res);
    if (!res.ok) throw new Error(data?.errors?.[0]?.message ?? `Duffel cancellation quote failed ${res.status}`);
    return data.data;
}

export async function confirmDuffelCancellation(cancellationId: string): Promise<any> {
    const res = await supplierFetch('duffel', 'cancel', `${DUFFEL_BASE}/air/order_cancellations/${cancellationId}/actions/confirm`, {
        method: 'POST',
        headers: duffelHeaders(),
        signal: AbortSignal.timeout(12_000),
    });
    const data: any = await supplierJson(res);
    if (!res.ok) throw new Error(data?.errors?.[0]?.message ?? `Duffel cancellation confirm failed ${res.status}`);
    return data.data;
}

/**
 * The cancellations Duffel holds for an order — quoted and confirmed alike. One made in the
 * Duffel dashboard is here too, which is how its refund is known to a booking that never
 * asked for it.
 */
export async function listDuffelOrderCancellations(orderId: string): Promise<any[]> {
    const res = await supplierFetch('duffel', 'lookup', `${DUFFEL_BASE}/air/order_cancellations?order_id=${encodeURIComponent(orderId)}`, {
        headers: duffelHeaders(),
        signal: AbortSignal.timeout(12_000),
    });
    const data: any = await supplierJson(res);
    if (!res.ok) throw Object.assign(new Error(data?.errors?.[0]?.message ?? `Duffel cancellations fetch failed ${res.status}`), { status: res.status });
    return Array.isArray(data?.data) ? data.data : [];
}

export async function getDuffelOrder(orderId: string): Promise<any> {
    const res = await supplierFetch('duffel', 'lookup', `${DUFFEL_BASE}/air/orders/${orderId}`, {
        headers: duffelHeaders(),
        signal: AbortSignal.timeout(12_000),
    });
    const data: any = await supplierJson(res);
    if (!res.ok) throw Object.assign(new Error(data?.errors?.[0]?.message ?? `Duffel order fetch failed ${res.status}`), { status: res.status });
    return data.data;
}

export function mapDuffelStatus(order: any): string {
    if (order?.cancelled_at) {
        return 'cancelled';
    }

    const documents: any[] = order?.documents ?? [];
    const hasTicket = documents.some((doc: any) => doc.type === 'electronic_ticket');
    if (hasTicket) {
        return 'ticketed';
    }

    if (order?.payment_status?.awaiting_payment) {
        return 'awaiting_payment';
    }

    return 'confirmed';
}

// ─── Offer normalization ──────────────────────────────────────────────────────

export function parseDuffelOffer(offer: any, cabinClassFallback?: string): FlightResult {
    const allSegments: any[] = [];

    offer.slices.forEach((slice: any, sliceIdx: number) => {
        slice.segments.forEach((seg: any) => {
            allSegments.push({
                segmentIndex: sliceIdx,
                airline: seg.operating_carrier?.iata_code || seg.marketing_carrier?.iata_code,
                airlineName: seg.operating_carrier?.name || seg.marketing_carrier?.name,
                origin: seg.origin.iata_code,
                destination: seg.destination.iata_code,
                flightNumber: `${seg.marketing_carrier.iata_code}${seg.marketing_carrier_flight_number}`,
                departure: { ...airportPlace(seg.origin), terminal: seg.origin_terminal, time: seg.departing_at },
                arrival: { ...airportPlace(seg.destination), terminal: seg.destination_terminal, time: seg.arriving_at },
                duration: parseDuffelDuration(seg.duration),
                stops: 0,
                aircraft: seg.aircraft?.name,
                cabinClass: seg.passengers?.[0]?.cabin_class || cabinClassFallback,
            });
        });
    });

    const firstSeg = allSegments[0];
    const lastSeg = allSegments[allSegments.length - 1];

    const refundCond = offer.conditions?.refund_before_departure;
    const isRefundable = refundCond?.allowed === true;

    return {
        provider: 'duffel',
        offer_id: offer.id,
        price: parseFloat(offer.total_amount),
        currency: offer.total_currency,
        airline: offer.owner.name,
        departure_time: firstSeg?.departure?.time,
        arrival_time: lastSeg?.arrival?.time,
        duration: offer.slices.reduce((acc: number, s: any) => acc + parseDuffelDuration(s.duration), 0),
        stops: offer.slices.reduce((acc: number, s: any) => acc + (s.segments.length - 1), 0),
        remaining_seats: offer.available_seats || null,
        segments: allSegments,
        refundable: isRefundable,
        raw: offer,
    } as any;
}

export function normalizedToFlightOffer(result: FlightResult, tripType: 'one-way' | 'round-trip' | 'multi-city' = 'one-way'): any {
    const raw: any = result.raw;
    const allSegments: any[] = (result as any).segments ?? (raw?.slices ? parseDuffelOffer(raw).segments : []);

    const price = typeof result.price === 'number' ? result.price : 0;

    return {
        offerId: result.offer_id,
        provider: result.provider,
        price: {
            total: price,
            // Duffel spells these `base_amount` and `tax_amount`; the camelCase names are
            // another provider's. Neither ever matched, so the fallbacks always won and
            // every Duffel fare reported its whole total as base fare with zero tax — on
            // MNL→ICN, 112.50 base / 0 tax for a fare that is really 60.00 and 52.50.
            base: Number((raw as any).base_amount ?? (raw as any).baseFare ?? price),
            taxes: Number((raw as any).tax_amount ?? (raw as any).taxes ?? 0),
            currency: result.currency,
            // Per traveller, which is what the card's "/person" label promises.
            //
            // Duffel sends no `pricePerAdult`, so this was `?? price` — the whole party's
            // total, wearing a per-person label. A search for three adults offered every
            // fare at three times its real price, and like the stay-total bug on hotel
            // cards it was exactly right for a party of one, which is the only size
            // anybody searched while testing.
            //
            // An average, not an adult fare: Duffel prices the offer as a whole and
            // publishes no per-passenger breakdown, so a party with children spreads their
            // cheaper seats across everyone. For an adults-only party — nearly all of them,
            // and what the client's own fallback assumes — the two are the same number.
            pricePerAdult: price / Math.max(1, (raw as any)?.passengers?.length ?? 1),
        },
        segments: allSegments,
        totalDuration: result.duration,
        // Each direction's own elapsed time, as Duffel quotes it. The times on the
        // segments carry no UTC offset, so the client cannot work this out by
        // subtracting them — it would be off by the zone gap between the two ends.
        sliceDurations: Array.isArray(raw?.slices)
            ? raw.slices.map((s: any) => parseDuffelDuration(s.duration))
            : undefined,
        totalStops: result.stops,
        refundable: (result as any).refundable ?? false,
        farePolicy: (raw as any).farePolicy ?? null,
        baggage: duffelBaggage(raw),
        seatsRemaining: result.remaining_seats ?? undefined,
        tripType,
        traceId: result.traceId,
        _rawOffer: raw,
        normalizedPriceUsd: price,
        bestScore: 0,
        physicalFlightId: result.offer_id,
    };
}

// ─── Utilities ────────────────────────────────────────────────────────────────

/**
 * The bags the fare includes for a traveller, as Duffel publishes them: per passenger, per
 * segment, as `baggages: [{ type: 'carry_on' | 'checked', quantity }]`.
 *
 * The least generous segment wins — a checked bag allowed on the way out but not on the
 * way back is not a checked bag the traveller has. The first passenger's allowance stands
 * for the party. Undefined when Duffel says nothing, so a card shows no bag line rather than
 * "No checked bag" on a fare that may well have one.
 */
function duffelBaggage(raw: any): { cabinBag: boolean; checkedBags: number } | undefined {
    const allowances: Array<{ carryOn: number; checked: number }> = [];
    for (const slice of raw?.slices ?? []) {
        for (const segment of slice?.segments ?? []) {
            const bags = segment?.passengers?.[0]?.baggages;
            if (!Array.isArray(bags)) continue;
            const count = (type: string) => bags.filter((b: any) => b?.type === type)
                .reduce((n: number, b: any) => n + (Number(b?.quantity) || 0), 0);
            allowances.push({ carryOn: count('carry_on'), checked: count('checked') });
        }
    }
    if (allowances.length === 0) return undefined;
    return {
        cabinBag:    Math.min(...allowances.map((a) => a.carryOn)) > 0,
        checkedBags: Math.min(...allowances.map((a) => a.checked)),
    };
}

/**
 * One end of a segment: the code, plus the airport and city named the way Duffel
 * names them, for the itinerary's "Hamad International Airport (DOH)". The names
 * are left off, not guessed, when Duffel sends none.
 */
function airportPlace(place: any): { airport: string; airportName?: string; city?: string } {
    return {
        airport: place?.iata_code,
        airportName: place?.name || undefined,
        city: place?.city_name || place?.city?.name || undefined,
    };
}

function parseDuffelDuration(duration: string): number {
    const matches = duration?.match(/P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?/);
    if (!matches) return 0;
    const days = parseInt(matches[1] || '0');
    const hours = parseInt(matches[2] || '0');
    const minutes = parseInt(matches[3] || '0');
    return days * 24 * 60 + hours * 60 + minutes;
}

function sleep(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ─── Airline-initiated changes ────────────────────────────────────────────────

/**
 * The schedule changes an airline made to an order — retimed, renumbered or cancelled flights.
 * Duffel holds them until someone accepts, cancels or changes the order in response.
 */
export async function listDuffelAirlineChanges(orderId: string): Promise<any[]> {
    const res = await supplierFetch('duffel', 'lookup',
        `${DUFFEL_BASE}/air/airline_initiated_changes?order_id=${encodeURIComponent(orderId)}`, {
            headers: duffelHeaders(),
            signal: AbortSignal.timeout(12_000),
        });
    const data: any = await supplierJson(res);
    if (!res.ok) throw Object.assign(new Error(data?.errors?.[0]?.message ?? `Duffel changes fetch failed ${res.status}`), { status: res.status });
    return Array.isArray(data?.data) ? data.data : [];
}

/** Accept the airline's new itinerary for the traveller. Not reversible at the airline. */
export async function acceptDuffelAirlineChange(changeId: string): Promise<any> {
    const res = await supplierFetch('duffel', 'book',
        `${DUFFEL_BASE}/air/airline_initiated_changes/${encodeURIComponent(changeId)}/actions/accept`, {
            method: 'POST',
            headers: duffelHeaders(),
            signal: AbortSignal.timeout(20_000),
        });
    const data: any = await supplierJson(res);
    if (!res.ok) throw Object.assign(new Error(data?.errors?.[0]?.message ?? `Duffel change accept failed ${res.status}`), { status: res.status });
    return data.data;
}
