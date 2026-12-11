/**
 * The property as the supplier described it when the booking was made.
 *
 * Captured once, at confirm, and read by every document the guest keeps. Not looked up later,
 * for two reasons that are different in kind:
 *
 *  - **`hotel_content` is a catalogue, not a record.** Three jobs write it and they write
 *    different columns: the portfolio sync fills 1.27M rows with no contact details, the
 *    backfill fills images only, and the job that does fetch a phone number covers the thirty
 *    most-searched cities. A booked hotel outside those thirty can hold a null phone for ever.
 *  - **A catalogue row can change under a booking.** A re-sync, a delisting, or the hotel
 *    changing its number silently rewrites what a guest was told months ago. A booking is a
 *    contract at a point in time, and ADR-0023 already holds its cancellation terms to that
 *    rule; the property is the same kind of fact.
 *
 * One supplier call per booking, never one per rendered document — a voucher has to open in
 * five years, offline, after the hotel has left the supplier's inventory.
 *
 * Nothing here throws. It runs after the money has moved and the booking is recorded, and the
 * whole point of a snapshot is that its absence costs a phone number, not a booking.
 */

import { tgxGraphQL, getTgxConfig } from '@/lib/hotels/travelgatex';

export interface PropertySnapshot {
    capturedAt:   string;
    source:       'travelgatex';
    hotelCode:    string;
    name:         string | null;
    address:      string | null;
    city:         string | null;
    country:      string | null;
    postalCode:   string | null;
    phone:        string | null;
    email:        string | null;
    checkInTime:  string | null;
    checkOutTime: string | null;
    latitude:     number | null;
    longitude:    number | null;
    /** The property's own arrival notes, English where it offers one. */
    instructions: string | null;
}

const QUERY = `
query TgxPropertySnapshot($criteria: HotelXHotelListInput!) {
  hotelX { hotels(criteria: $criteria) { edges { node { hotelData {
    code hotelName
    location { coordinates { latitude longitude } address city country zipCode }
    contact { email telephone }
    checkIn  { schedule { startTime } instructions { language text } }
    checkOut { schedule { startTime } }
  } } } } }
}`;

/** English where the property has it, otherwise whatever it does have, otherwise nothing. */
function arrivalNote(instructions: Array<{ language?: string; text?: string }> | null | undefined): string | null {
    if (!Array.isArray(instructions) || !instructions.length) return null;
    const en = instructions.find((i) => String(i?.language ?? '').toLowerCase().startsWith('en'));
    return (en?.text ?? instructions[0]?.text ?? null) || null;
}

export async function capturePropertySnapshot(hotelCode: string | null | undefined): Promise<PropertySnapshot | null> {
    if (!hotelCode) return null;
    try {
        const cfg  = getTgxConfig();
        const res  = await tgxGraphQL(QUERY, { criteria: { access: cfg.accessCode, hotelCodes: [hotelCode] } }, 15_000);
        const d    = res?.data?.hotelX?.hotels?.edges?.[0]?.node?.hotelData;
        if (!d) return null;

        const loc = d.location ?? {};
        return {
            capturedAt:   new Date().toISOString(),
            source:       'travelgatex',
            hotelCode,
            name:         d.hotelName ?? null,
            address:      loc.address ?? null,
            city:         loc.city ?? null,
            country:      loc.country ?? null,
            postalCode:   loc.zipCode ?? null,
            phone:        d.contact?.telephone ?? null,
            email:        d.contact?.email ?? null,
            checkInTime:  d.checkIn?.schedule?.startTime ?? null,
            checkOutTime: d.checkOut?.schedule?.startTime ?? null,
            latitude:     typeof loc.coordinates?.latitude === 'number' ? loc.coordinates.latitude : null,
            longitude:    typeof loc.coordinates?.longitude === 'number' ? loc.coordinates.longitude : null,
            instructions: arrivalNote(d.checkIn?.instructions),
        };
    } catch (err: any) {
        console.error(`[property-snapshot] could not capture ${hotelCode}:`, err?.message);
        return null;
    }
}
