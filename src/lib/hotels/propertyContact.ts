/**
 * Where a property is and how to reach it, for the documents a guest actually carries.
 *
 * Read at send time rather than stored with the booking: a guest arriving today wants the
 * number that works today. The rate terms are the opposite and are snapshotted (ADR-0023).
 *
 * Never throws. Every caller is on a path where the money has already moved, so a property
 * lookup that fails has to stay a missing address rather than become a failed confirmation.
 * `.catch()` alone is not enough for that — reaching `prisma.hotel_content` can throw
 * synchronously when the generated client has no such model, which is how this took 29 tests
 * down before the try/catch went round it.
 */

import { prisma } from '@/lib/prisma';

export interface PropertyContact {
    address:      string | null;
    phone:        string | null;
    checkInTime:  string | null;
    checkOutTime: string | null;
}

const NONE: PropertyContact = { address: null, phone: null, checkInTime: null, checkOutTime: null };

export async function propertyContact(hotelCode: string | null | undefined): Promise<PropertyContact> {
    if (!hotelCode) return NONE;
    try {
        const row = await prisma.hotel_content.findUnique({
            where:  { hotel_id: hotelCode },
            select: { address: true, city: true, country: true, contact_info: true, check_in_time: true, check_out_time: true },
        });
        if (!row) return NONE;
        return {
            address:      joinAddress(row.address, row.city, row.country),
            phone:        (row.contact_info as { phone?: string } | null)?.phone ?? null,
            checkInTime:  row.check_in_time ?? null,
            checkOutTime: row.check_out_time ?? null,
        };
    } catch (err: any) {
        console.error(`[property] could not read content for ${hotelCode}:`, err?.message);
        return NONE;
    }
}

/**
 * Suppliers often end the street address with the city already, so appending it blindly prints
 * "…Songpa-gu, Seoul, Seoul, KR". The voucher screen applies the same rule, so the two documents
 * cannot disagree about where the hotel is.
 */
export function joinAddress(...parts: Array<string | null | undefined>): string | null {
    return parts
        .filter((part): part is string => Boolean(part))
        .filter((part, i, all) => !all.slice(0, i).some((prev) => prev.toLowerCase().includes(part.toLowerCase())))
        .join(', ') || null;
}
