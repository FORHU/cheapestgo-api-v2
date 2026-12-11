/**
 * Give bookings taken before snapshots existed the property record they should have had.
 *
 * Scoped to bookings, not to the catalogue, and that is the whole point: there are 1.27M hotels
 * and eleven of them have ever been slept in. Enriching the catalogue to serve the eleven is the
 * wrong shape of work and still would not be correct, because a catalogue row can change under a
 * booking (ADR-0007).
 *
 * Only ever adds. A booking that already has a snapshot keeps it — re-capturing would replace
 * what the guest was told with what the supplier says today, which is the thing this exists to
 * prevent. One supplier call per booking, oldest first, capped per run.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { capturePropertySnapshot } from '@/lib/hotels/propertySnapshot';
import { parseTgxOptionToken } from '@/lib/hotels/providers/travelgatex.provider';

export const DEFAULT_SNAPSHOT_BACKFILL_LIMIT = 50;

export interface SnapshotBackfillReport {
    considered: number;
    captured:   string[];
    /** Bookings with no hotel code to ask about, which no amount of retrying will fix. */
    unknown:    string[];
    failed:     string[];
}

export async function backfillPropertySnapshots(limit = DEFAULT_SNAPSHOT_BACKFILL_LIMIT): Promise<SnapshotBackfillReport> {
    const report: SnapshotBackfillReport = { considered: 0, captured: [], unknown: [], failed: [] };

    const pending = await prisma.hotel_bookings.findMany({
        // `DbNull` is the SQL NULL; `JsonNull` would be a stored JSON `null`, which is a different thing.
        where:   { property_snapshot: { equals: Prisma.DbNull } },
        orderBy: { created_at: 'asc' },
        take:    limit,
        select:  { booking_reference: true, hotel_code: true, prebook_ref: true },
    });

    for (const row of pending) {
        report.considered++;
        // The supplier does not always echo the hotel code back, but the option token always
        // carries it: the same recovery the confirm and rebuild paths use.
        const code = row.hotel_code
            ?? (row.prebook_ref ? parseTgxOptionToken(row.prebook_ref).hotelCode : null)
            ?? null;
        if (!code) { report.unknown.push(row.booking_reference); continue; }

        const snapshot = await capturePropertySnapshot(code);
        if (!snapshot) { report.failed.push(row.booking_reference); continue; }

        try {
            await prisma.hotel_bookings.update({
                where: { booking_reference: row.booking_reference },
                data:  { property_snapshot: snapshot as never, ...(row.hotel_code ? {} : { hotel_code: code }) },
            });
            report.captured.push(row.booking_reference);
        } catch (err: any) {
            console.error(`[snapshot-backfill] could not store ${row.booking_reference}:`, err?.message);
            report.failed.push(row.booking_reference);
        }
    }

    return report;
}
