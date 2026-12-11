/**
 * What a guest needs at the property's front desk, read back out of the database.
 *
 * The confirmation screen is client state and does not survive a refresh, and the confirm
 * response is a one-shot. Everything here is already stored at booking time — the supplier's
 * reference on `hotel_bookings`, the party on `hotel_booking_guests`, the board in
 * `provider_metadata`, the terms in `booking_policy_snapshots`, and the property's own address
 * and desk hours in `hotel_content` — so any later request can answer with the same facts
 * rather than the traveller being asked to have kept the tab open.
 *
 * Never throws. Every caller is a read path for a booking that already exists; a missing phone
 * number must not turn a status lookup into an error.
 */

import { prisma } from '@/lib/prisma';
import { propertyContact } from '@/lib/hotels/propertyContact';

export interface DeskDetails {
    supplierReference: string | null;
    propertyAddress:   string | null;
    propertyPhone:     string | null;
    checkInTime:       string | null;
    checkOutTime:      string | null;
    board:             string | null;
    guestNames:        string[];
    policySummary:     string | null;
}

const NONE: DeskDetails = {
    supplierReference: null, propertyAddress: null, propertyPhone: null,
    checkInTime: null, checkOutTime: null, board: null, guestNames: [], policySummary: null,
};

export async function deskDetailsFor(reference: string): Promise<DeskDetails> {
    try {
        const [hotel, booking, snapshot] = await Promise.all([
            prisma.hotel_bookings.findUnique({
                where:  { booking_reference: reference },
                select: { id: true, supplier_reference: true, hotel_code: true, property_snapshot: true },
            }),
            prisma.bookings.findFirst({
                where:  { booking_id: reference },
                select: { provider_metadata: true, holder_first_name: true, holder_last_name: true },
            }),
            prisma.booking_policy_snapshots.findUnique({
                where:  { booking_id: reference },
                select: { summary: true },
            }),
        ]);

        const meta = (booking?.provider_metadata ?? {}) as { hotelCode?: string | null; supplierRef?: string | null; board?: string | null };

        // The booking's own copy wins over the catalogue. `hotel_content` is shared and mutable:
        // a re-sync or a delisting would otherwise change what a guest was told months ago, and
        // for most properties it holds no phone number at all. The catalogue is the fallback for
        // bookings taken before snapshots existed (ADR-0007).
        const snap = (hotel?.property_snapshot ?? null) as {
            address?: string | null; city?: string | null; country?: string | null;
            phone?: string | null; checkInTime?: string | null; checkOutTime?: string | null;
        } | null;
        // `hotel_code` is often null on the attempt — the supplier does not always echo it back —
        // so the copy written into provider_metadata at confirm is the better of the two.
        const catalogue = snap ? null : await propertyContact(hotel?.hotel_code ?? meta.hotelCode ?? null);
        const property = snap
            ? {
                address:      [snap.address, snap.city, snap.country].filter(Boolean).join(', ') || null,
                phone:        snap.phone ?? null,
                checkInTime:  snap.checkInTime ?? null,
                checkOutTime: snap.checkOutTime ?? null,
            }
            : catalogue!;

        const guests = hotel?.id
            ? await prisma.hotel_booking_guests.findMany({
                where:   { booking_id: hotel.id },
                orderBy: { position: 'asc' },
                select:  { first_name: true, last_name: true },
            })
            : [];

        // The holder first, then everyone else, and no one twice: the holder is usually also
        // recorded as the first occupant.
        const names = [
            `${booking?.holder_first_name ?? ''} ${booking?.holder_last_name ?? ''}`.trim(),
            ...guests.map((g) => `${g.first_name} ${g.last_name}`.trim()),
        ].filter((n, i, all) => n.length > 0 && all.indexOf(n) === i);

        return {
            supplierReference: hotel?.supplier_reference ?? meta.supplierRef ?? null,
            propertyAddress:   property.address,
            propertyPhone:     property.phone,
            checkInTime:       property.checkInTime,
            checkOutTime:      property.checkOutTime,
            board:             meta.board ?? null,
            guestNames:        names,
            policySummary:     snapshot?.summary ?? null,
        };
    } catch (err: any) {
        console.error(`[desk] could not read the booking's details for ${reference}:`, err?.message);
        return NONE;
    }
}
