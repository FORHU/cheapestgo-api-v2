// ─── Hotel search types ───────────────────────────────────────────────────────

export type DestinationRung = 'city' | 'district' | 'poi' | 'province' | 'country';

export type InventoryScope = Exclude<DestinationRung, 'poi'> | 'nearby';

export interface HotelSearchParams {
    checkin: string;
    checkout: string;

    /**
     * This caller will come back for the rest, so answer after the first supplier wave.
     *
     * Opt-in per call, not a global setting, because only one of the two search surfaces can
     * use it. `/hotels/search/stream` already delivers progressively — it emits `done` on the
     * first pass and keeps the connection open — and decides whether to keep collecting from
     * `truncated`. Hand it a deliberately partial answer and it sees a complete one: it would
     * close with a third of the city and the page would show that as the finished result.
     *
     * So the blocking `/hotels/search` sets this and the stream does not. See
     * `PARTIAL_FIRST_WAVE` in `lib/hotels/search.ts`, which must also be on.
     */
    allowPartial?: boolean;
    inventoryScope?: InventoryScope;
    areaName?: string;
    parentCity?: string;
    placeId?: string;
    /** Resolved from the server catalog, never accepted from the client. */
    candidateCodes?: string[];
    onRates?: (rates: HotelBatchRate[]) => void;
    adults?: number;
    children?: number;
    childrenAges?: number[];
    currency?: string;
    guest_nationality?: string;
    destinationCode?: string;
    cityName?: string;
    countryCode?: string;
    hotelCode?: string;
    rooms?: number;
    rung?: DestinationRung;
    lat?: number;
    lng?: number;
    bbox?: [number, number, number, number];
    /**
     * The rung the traveller actually picked, kept after `rung` is downgraded to 'city'.
     *
     * A sub-area — a London borough, a Paris arrondissement, a Tokyo ku — has to be *searched*
     * as its parent city, because OTV serves only the City rung (ADR-0006). Without a second
     * field the downgrade erases the fact that the traveller asked for somewhere smaller, and
     * the answer comes back as the whole city. 'city' is never a sub-area: a city's own box is
     * tighter than its real hotel spread (Jeju's excludes Seogwipo, 27km out), which is what
     * the radius is for.
     */
    areaRung?: DestinationRung;
}

export interface HotelBatchRate {
    hotelId: string;
    price: number;
    currency: string;
    offerId: string;
    refundableTag: string;
    boardCode?: string;
}

export interface HotelSearchResult {
    data: any[];
    allMappable: any[];
    totalCount: number;
    /**
     * The supplier did not finish: it timed out mid-answer, or some of the hotel-code
     * batches never came back. The results are real but incomplete, and asking again may
     * collect the rest.
     *
     * Absent or false means the answer is whole. A slow answer is not a truncated one —
     * a destination search that takes 17s and returns 264 hotels finished, and re-asking it
     * returns the same 264 for a second round of supplier requests.
     */
    truncated?: boolean;

    /**
     * This answer is the first wave only, and the rest is being collected right now.
     *
     * Deliberate, and the opposite of [truncated] in what it asks of the caller. `truncated`
     * means the supplier failed us and asking again might do better. `partial` means we chose
     * to answer early: a city of 1,952 hotel codes is ten supplier requests run four at a
     * time, so the whole answer costs three sequential rounds and the first costs one. The
     * remaining rounds continue after this response and overwrite the cached entry when they
     * land.
     *
     * So the caller must **not** re-run the search against the supplier. It should ask the
     * same question again after [retryAfterMs], which will be served from cache in about
     * 0.2s — complete, and with `partial` absent.
     */
    partial?: boolean;

    /** How long to wait before asking again, when [partial] is set. */
    retryAfterMs?: number;
}

export interface HotelListing {
    hotelId: string;
    id: string;
    name: string;
    price: number;
    currency: string;
    offerId?: string;
    refundableTag?: string;
    starRating: number;
    images: string[];
    image: string;
    lat: number;
    lng: number;
    coordinates: { lat: number; lng: number };
    address: string;
    location?: string;
    city: string;
    country: string;
    description: string;
    amenities: string[];
    reviewRating: number;
    rating: number;
    reviews: number;
    reviewCount: number;
    checkInTime?: string | null;
    checkOutTime?: string | null;
    boardCode?: string;
    roomTypes?: RoomType[];
    priceLoading?: boolean;
    /** The whole stay, beside the nightly `price` the card advertises (ADR-0020). */
    stayTotal?: number;
    /** The nights `stayTotal` spans. */
    nights?: number;
    provider?: string;
    _tgxToken?: string;
}

export interface RoomType {
    offerId: string;
    roomName: string;
    roomCode?: string;
    boardCode: string;
    price: number;
    net: number;
    gross: number;
    currency: string;
    refundable: boolean;
    refundableTag: string;
    cancelPolicy?: TgxCancelPolicy;
    rates?: RoomRate[];
}

export interface RoomRate {
    retailRate: {
        total: Array<{ amount: number; currency: string }>;
        currency: string;
    };
    refundableTag: string;
    cancellationPolicies: TgxCancelPenalty[];
    _tgx?: {
        token: string;
        id: string;
        boardCode: string;
        paymentType: string;
        cancelPolicy?: TgxCancelPolicy;
    };
}

export interface TgxCancelPolicy {
    refundable: boolean;
    cancelPenalties?: TgxCancelPenalty[];
}

export interface TgxCancelPenalty {
    deadline: string;
    hoursBefore: number;
    penaltyType: string;
    currency: string;
    value?: number;
}

// ─── Booking types ────────────────────────────────────────────────────────────

export type BookingPolicyType = 'free_cancellation' | 'non_refundable' | 'partial_refund' | 'tiered';

export interface PolicyTier {
    id: string;
    cancelDeadline: string;
    penaltyAmount: number;
    penaltyType: 'fixed' | 'percent' | 'nights';
    currency: string;
    tierOrder: number;
}

export interface BookingPolicySnapshot {
    id: string;
    bookingId: string;
    policyType: BookingPolicyType;
    summary: string | null;
    refundableTag: string | null;
    hotelRemarks: string[];
    noShowPenalty: number;
    earlyDepartureFee: number;
    freeCancelDeadline: string | null;
    tiers: PolicyTier[];
    // The row also has `raw_liteapi_response`, a second audit blob left behind by the
    // retired LiteAPI supplier. We write `raw_provider_response` and read neither — a
    // cancellation is computed from the tiers, never from the blob. See CONTEXT.md.
    capturedAt: string;
}

export interface CancellationPolicy {
    refundableTag?: 'RFN' | 'NRFN' | string;
    cancelPolicyInfos?: CancelPolicyInfo[];
}

export interface CancelPolicyInfo {
    cancelTime: string;
    amount: number;
    currency: string;
    type: string;
}

export interface HolderInput {
    firstName: string;
    lastName: string;
    email: string;
}

export interface GuestInput {
    firstName: string;
    lastName: string;
    age?: number;
}

export interface TgxConfirmInput {
    quoteToken: string;
    holder: HolderInput;
    guests: GuestInput[];
    propertyName: string;
    propertyImage?: string;
    roomName: string;
    checkIn: string;
    checkOut: string;
    adults: number;
    children: number;
    currency: string;
    specialRequests?: string;
    paymentIntentId?: string;
    voucherCode?: string;
    discountAmount?: number;
    cancellationPolicies?: any;
}

export interface ConfirmAndSaveResult {
    success: boolean;
    providerConfirmed?: boolean;
    data?: {
        bookingId: string;
        status: string;
        policyType: string;
        policySummary: string;
        totalPrice?: number;
        currency?: string;
    };
    error?: string;
}

export interface CancellationResult {
    isCancellable: boolean;
    refundable: boolean;
    refundAmount: number;
    penaltyAmount: number;
    currency: string;
    refundType: 'full_refund' | 'partial_refund' | 'no_refund';
    message: string;
    appliedTier: PolicyTier | null;
    policyUsed: 'standard' | 'non_refundable' | 'free_cancellation';
    debug?: {
        now: string;
        checkIn: string;
        tiersChecked: number;
    };
}

// ─── Autocomplete types ───────────────────────────────────────────────────────

export interface AutocompleteResult {
    type: 'city' | 'country';
    title: string;
    subtitle: string;
    countryCode: string;
    id?: string;
    code?: string;
}

// ─── Landing Walk ─────────────────────────────────────────────────────────────

/**
 * The one promoted stay the landing page's Walk shows for a destination.
 *
 * Assembled from `hotel_deals` with `hotel_content` filling the gaps. Deliberately flat
 * and deliberately small: the landing page renders on a timer and this crosses the wire
 * four times per render, once per act.
 *
 * `price` is a promoted figure for the dates on the deal row, not a quote for the
 * visitor's dates — the card links into a real search rather than offering to book this.
 */
export interface FeaturedStay {
    hotelCode:   string | null;
    name:        string;
    /** Street address or the neighbourhood the admin promoted it under. */
    location:    string | null;
    city:        string;
    countryCode: string | null;
    price:       number;
    currency:    string;
    stars:       number | null;
    /** Review score out of 10, not the star rating. */
    rating:      number | null;
    /** "Free cancel", "-20%" — whatever the deal is flagged with. */
    badge:       string | null;
    images:      string[];
    lat:         number | null;
    lng:         number | null;
    /** When the deal was last touched. Lets a caller judge whether the price is stale. */
    refreshedAt: string | null;
}

// Pricing lives in @/lib/pricing, not here.
//
// This file used to carry a second HOTEL_MARKUP, BUNDLE_MARKUP, applyMarkup and
// toStripeAmount — all unimported, both rates hardcoded to 0 as "disabled", and a
// zero-decimal currency list that disagreed with the real one. Nothing read them, so
// nothing was broken; what they were was a trap for whoever reached for a markup helper
// and found this one first.
