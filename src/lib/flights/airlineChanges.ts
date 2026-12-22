/**
 * Airline-initiated changes: what an airline did to a sold flight after the sale.
 *
 * Duffel reports one with `order.airline_initiated_change_detected` and keeps it open until the
 * seller responds. Nothing here responds on its own. A traveller may prefer a refund to a new
 * time, so the queue records the change and a member of staff decides, from the console, after
 * talking to the traveller.
 *
 * Only a compact view of each slice is kept — places, times and flight numbers — so the table
 * never holds passenger details.
 */

export interface ChangedSegment {
    origin:        string | null;
    destination:   string | null;
    departingAt:   string | null;
    arrivingAt:    string | null;
    flight:        string | null;
}

export interface ChangedSlice {
    origin:      string | null;
    destination: string | null;
    segments:    ChangedSegment[];
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Duffel's slices reduced to what a person comparing two itineraries needs. */
export function compactSlices(slices: unknown): ChangedSlice[] {
    if (!Array.isArray(slices)) return [];
    return slices.map((slice: any) => ({
        origin:      text(slice?.origin?.iata_code),
        destination: text(slice?.destination?.iata_code),
        segments: (Array.isArray(slice?.segments) ? slice.segments : []).map((seg: any) => {
            const carrier = text(seg?.marketing_carrier?.iata_code) ?? text(seg?.operating_carrier?.iata_code);
            const number  = text(seg?.marketing_carrier_flight_number) ?? text(seg?.operating_carrier_flight_number);
            return {
                origin:      text(seg?.origin?.iata_code),
                destination: text(seg?.destination?.iata_code),
                departingAt: text(seg?.departing_at),
                arrivingAt:  text(seg?.arriving_at),
                flight:      carrier && number ? carrier + ' ' + number : number,
            };
        }),
    }));
}

export const CHANGE_ACTIONS = ['accepted', 'cancelled', 'changed'] as const;
export type ChangeAction = (typeof CHANGE_ACTIONS)[number];

/** The row a Duffel change object is written as. */
export function changeRecord(change: any) {
    const actionTaken = CHANGE_ACTIONS.find(a => a === change?.action_taken) ?? null;
    const actions = Array.isArray(change?.available_actions)
        ? change.available_actions.filter((a: unknown): a is string => typeof a === 'string')
        : [];
    const detected = Date.parse(change?.created_at);
    const actedAt  = Date.parse(change?.action_taken_at);
    return {
        duffel_change_id:  String(change.id),
        duffel_order_id:   String(change.order_id),
        available_actions: actions,
        action_taken:      actionTaken,
        action_taken_at:   Number.isFinite(actedAt) ? new Date(actedAt) : null,
        added:             compactSlices(change?.added) as unknown as object,
        removed:           compactSlices(change?.removed) as unknown as object,
        detected_at:       Number.isFinite(detected) ? new Date(detected) : new Date(),
    };
}
