import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { addStaffBookingNote, bookingHistory, listAdminBookings } from '@/repositories/adminBookings.repository';

const state = vi.hoisted(() => ({ tx: null as Prisma.TransactionClient | null }));
vi.mock('@/lib/prisma', () => ({
    get prisma() {
        return state.tx;
    },
}));

/**
 * The "Needs attention" view against real SQL: each reason is a state the sweeps cannot
 * finish, and a booking that is merely in progress stays out of it.
 */
describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('the booking desk in PostgreSQL', () => {
    const db = new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL });
    afterAll(() => db.$disconnect());

    it('queues stuck bookings with a reason, keeps fresh ones out and records staff notes', async () => {
        const rollback = new Error('discard fixtures');
        await expect(db.$transaction(async (tx) => {
            state.tx = tx;
            const tag = randomUUID();
            const user = await tx.users.create({ data: { email: `${tag}@example.test` }, select: { id: true } });
            const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
            const flight = (ref: string, created: Date, extra: Record<string, unknown> = {}) => tx.flight_bookings.create({
                data: { user_id: user.id, pnr: ref, provider: 'duffel', booking_reference: ref, total_price: 100,
                    status: 'awaiting_ticket', created_at: created, ...extra },
                select: { id: true },
            });
            const segment = (bookingId: string, departure: Date) => tx.flight_segments.create({
                data: { booking_id: bookingId, airline: 'PR', flight_number: '428', origin: 'MNL', destination: 'NRT', departure, arrival: departure },
            });

            const stuck = await flight(`STUCK-${tag}`, hoursAgo(3));
            await segment(stuck.id, new Date(Date.now() + 5 * 86400_000));
            const fresh = await flight(`FRESH-${tag}`, hoursAgo(0.5));
            await segment(fresh.id, new Date(Date.now() + 5 * 86400_000));
            const flown = await flight(`FLOWN-${tag}`, hoursAgo(24 * 40));
            await segment(flown.id, hoursAgo(24 * 30));
            const refund = await flight(`REFUND-${tag}`, hoursAgo(1), { status: 'refund_failed' });

            const queue = await listAdminBookings(1, tag, 'All', 'flight', 'attention');
            const reasons = Object.fromEntries(queue.bookings.map((b: any) => [b.id, b.attention]));
            expect(reasons).toEqual({
                [stuck.id]: 'No ticket two hours after booking',
                [refund.id]: 'Refund failed',
            });

            // The full list still answers with every booking, each saying whether it is stuck.
            const all = await listAdminBookings(1, tag, 'All', 'flight', 'all');
            expect(all.total).toBe(4);
            expect(all.bookings.find((b: any) => b.id === fresh.id)?.attention).toBeNull();
            expect(all.bookings.find((b: any) => b.id === flown.id)?.attention).toBeNull();

            // An open airline change puts a ticketed flight in the queue too.
            const ticketed = await flight(`CHANGED-${tag}`, hoursAgo(48), { status: 'ticketed', ticketed_at: hoursAgo(47) });
            await tx.flight_schedule_changes.create({
                data: { duffel_change_id: `aic_${tag}`, duffel_order_id: `ord_${tag}`, flight_booking_id: ticketed.id,
                    detected_at: new Date() },
            });
            const changed = await listAdminBookings(1, `CHANGED-${tag}`, 'All', 'all', 'attention');
            expect(changed.bookings[0]).toMatchObject({ id: ticketed.id, attention: 'Airline changed the schedule' });

            await addStaffBookingNote('flight_bookings', stuck.id, 'Called the airline, ticket due tonight',
                { email: 'ops@example.test' });
            const history = await bookingHistory('flight_bookings', stuck.id);
            expect(history.events.map(e => e.detail)).toContain('Called the airline, ticket due tonight · ops@example.test');
            await expect(addStaffBookingNote('flight_bookings', randomUUID(), 'nobody', {}))
                .rejects.toMatchObject({ statusCode: 404 });

            throw rollback;
        })).rejects.toBe(rollback);
    });
});
