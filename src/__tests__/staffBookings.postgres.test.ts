import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { bookingHistory, listAdminBookings } from '@/repositories/adminBookings.repository';
import { bookingsForIntents, listPayments } from '@/repositories/payments.repository';
import { SupportRepository } from '@/repositories/support.repository';
import { brandSalesTotals } from '@/repositories/managementReports.repository';

const state = vi.hoisted(() => ({ tx: null as Prisma.TransactionClient | null }));
vi.mock('@/lib/prisma', () => ({
    get prisma() {
        return state.tx;
    },
}));

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('staff booking search in PostgreSQL', () => {
    const db = new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL });
    afterAll(() => db.$disconnect());
    it('scopes counts, reservations, payment pages, chat queues and audit entries before pagination', async () => {
        const rollback = new Error('discard brand fixtures');
        await expect(db.$transaction(async tx => {
            state.tx = tx;
            const tag = randomUUID();
            const user = await tx.users.create({ data: { email: tag + '@example.test' } });
            const original = await brandSalesTotals('AirangGo');
            const ids = [];
            for (const [i, source_brand] of ['CheapestGo', 'GeomeeGo', null].entries()) {
                const sale = await tx.flight_bookings.create({ data: { user_id: user.id, pnr: 'PNR' + i,
                    source_brand, provider: 'test', total_price: 12, currency: 'USD', status: 'ticketed',
                    booking_reference: tag + '-' + i, payment_intent_id: 'pi_' + tag + i } });
                ids.push(sale.id);
                await tx.admin_audit_log.create({ data: { action: 'test_brand', target_id: sale.id } });
            }
            expect((await listAdminBookings(1, tag, 'All')).total).toBe(3);
            expect((await listAdminBookings(1, tag, 'AirangGo')).bookings.map(b => b.id)).toEqual([ids[1]]);
            expect((await brandSalesTotals('AirangGo')).totalBookings).toBe(original.totalBookings + 1);
            const money = await listPayments({ search: tag, brand: 'CheapestGo' }, { limit: 1, offset: 0 });
            expect(money.total).toBe(1);
            expect(money.rows[0].paymentIntentId).toBe('pi_' + tag + '0');
            const audit = await tx.admin_audit_log.findMany({ where: { target_id: { in: ids },
                subject_brand: { is: { brand: 'AirangGo' } } } });
            expect(audit.map(a => a.target_id)).toEqual([ids[1]]);
            const desk = new SupportRepository();
            for (const source_brand of ['CheapestGo', 'GeomeeGo']) {
                const chat = await tx.support_conversations.create({ data: { source_brand, assigned_admin_id: user.id } });
                await tx.support_messages.create({ data: { conversation_id: chat.id, sender_type: 'guest', body: 'Hello' } });
                expect(Boolean(await desk.findForStaff(chat.id, 'AirangGo'))).toBe(source_brand === 'GeomeeGo');
            }
            expect(await desk.listInbox('mine', user.id, 'AirangGo')).toHaveLength(1);
            expect((await desk.inboxCounts(user.id, 'All')).mine).toBe(2);
            expect((await desk.inboxCounts(user.id, 'CheapestGo')).mine).toBe(1);
            throw rollback;
        })).rejects.toBe(rollback);
    });
    it('finds supplier and customer references, joins one sale to its history and traces golf payments', async () => {
        const rollback = new Error('discard fixtures');
        await expect(
            db.$transaction(async (tx) => {
                state.tx = tx;
                const tag = randomUUID();
                const user = await tx.users.create({ data: { email: `${tag}@example.test` }, select: { id: true } });
                const ref = `CG-${tag}`,
                    supplier = `SUP-${tag}`,
                    pi = `pi_${tag}`;
                const stay = await tx.bookings.create({
                    data: {
                        user_id: user.id,
                        booking_id: ref,
                        property_name: 'Test stay',
                        room_name: 'Room',
                        check_in: new Date(),
                        check_out: new Date(),
                        total_price: 42,
                        holder_first_name: 'A',
                        holder_last_name: 'B',
                        holder_email: 'a@example.test',
                        payment_intent_id: pi,
                    },
                    select: { id: true },
                });
                const attempt = await tx.hotel_bookings.create({
                    data: {
                        user_id: user.id,
                        booking_reference: ref,
                        provider: 'test',
                        prebook_ref: tag,
                        amount_minor: 4200,
                        currency: 'USD',
                        payment_intent_id: pi,
                        supplier_reference: supplier,
                    },
                    select: { id: true },
                });
                await tx.hotel_booking_events.create({
                    data: {
                        booking_id: attempt.id,
                        to_status: 'CANCELLED',
                        actor: 'staff',
                        reason: 'Requested by guest',
                    },
                });
                await tx.notifications.create({
                    data: {
                        type: 'booking',
                        title: 'Booking Amended',
                        description: `Booking ${ref} contact details were changed by the guest.`,
                    },
                });
                for (const query of [supplier, ref, attempt.id]) {
                    const found = await listAdminBookings(1, query);
                    expect(found.total).toBe(1);
                    expect(found.bookings[0]).toMatchObject({
                        id: stay.id,
                        reference: ref,
                        supplierReference: supplier,
                    });
                }
                expect((await bookingHistory('bookings', stay.id)).events.map((e) => e.label)).toEqual(
                    expect.arrayContaining(['CANCELLED', 'Contact details amended']),
                );
                // Imports can contain the provider's metadata double-encoded.
                await tx.hotel_bookings.update({ where: { id: attempt.id }, data: { supplier_reference: null } });
                await tx.bookings.update({
                    where: { id: stay.id },
                    data: { provider_metadata: JSON.stringify({ supplierRef: supplier }) },
                });
                expect((await listAdminBookings(1, supplier)).bookings[0].supplierReference).toBe(supplier);
                const flight = await tx.flight_bookings.create({
                    data: {
                        user_id: user.id,
                        pnr: 'PNR116',
                        provider: 'test',
                        provider_order_id: `ord-${tag}`,
                        booking_reference: `AIR-${tag}`,
                        total_price: 10,
                        ticketed_at: new Date(),
                    },
                    select: { id: true },
                });
                expect((await listAdminBookings(1, `ord-${tag}`)).bookings[0]).toMatchObject({
                    id: flight.id,
                    ticketingStatus: 'Ticket issued',
                });
                expect((await bookingHistory('flight_bookings', flight.id)).events.map((e) => e.label)).toContain('Ticket issued');
                const session = await tx.booking_sessions.create({
                    data: {
                        user_id: user.id,
                        provider: 'test',
                        expires_at: new Date(),
                        booking_reference: `FAILED-${tag}`,
                        lifecycle_status: 'NEEDS_REVIEW',
                        payment_intent_id: `pi_attempt${tag}`,
                    },
                    select: { id: true },
                });
                expect((await listAdminBookings(1, `FAILED-${tag}`)).bookings[0]).toMatchObject({
                    id: session.id,
                    status: 'NEEDS_REVIEW',
                });
                const [course] = await tx.$queryRaw<
                    { id: string }[]
                >`INSERT INTO golf_courses (slug,name,country,city,holes) VALUES (${tag},'Test course','PH','Cebu',18) RETURNING id`;
                const tee = await tx.golf_tee_times.create({
                    data: {
                        course_id: course.id,
                        starts_at: new Date(),
                        spots: 4,
                        spots_left: 3,
                        price_per_player: 25,
                        currency: 'USD',
                    },
                    select: { id: true },
                });
                const golf = await tx.golf_bookings.create({
                    data: {
                        user_id: user.id,
                        course_id: course.id,
                        tee_time_id: tee.id,
                        reference: `GOLF-${tag}`,
                        players: 1,
                        lead_name: 'Golf guest',
                        contact_email: 'g@example.test',
                        course_currency: 'USD',
                        price_per_player: 25,
                        currency: 'USD',
                        fx_rate: 1,
                        green_fee: 25,
                        service_fee: 0,
                        total: 25,
                        hold_expires_at: new Date(),
                        free_cancel_until: new Date(),
                        payment_intent_id: `pi_golf${tag}`,
                    },
                    select: { id: true },
                });
                expect((await listAdminBookings(1, `GOLF-${tag}`)).bookings[0]).toMatchObject({
                    id: golf.id,
                    type: 'golf',
                    customerName: 'Golf guest',
                    totalAmount: 25,
                });
                const links = await bookingsForIntents([pi, `pi_golf${tag}`, `pi_attempt${tag}`, `pi_absent${tag}`]);
                expect(links.map((l) => l.id).sort()).toEqual([golf.id, stay.id].sort());
                throw rollback;
            }),
        ).rejects.toBe(rollback);
    });
    it('keeps undated tickets separate and only joins evidence belonging to this flight', async () => {
        const rollback = new Error('discard flight fixtures');
        await expect(db.$transaction(async tx => {
            state.tx = tx;
            const tag = randomUUID();
            const user = await tx.users.create({ data: { email: `${tag}@example.test` } });
            const intent = `pi_${tag}`;
            const flight = await tx.flight_bookings.create({ data: {
                user_id: user.id, pnr: 'HIST01', provider: 'test', total_price: 125,
                payment_intent_id: intent, ticket_numbers: ['test-document'], status: 'refunded',
            } });
            const sessionData = { provider: 'test', user_id: user.id, payment_intent_id: intent, expires_at: new Date() };
            const checkout = await tx.booking_sessions.create({ data: sessionData });
            await tx.flight_booking_events.create({ data: { session_id: checkout.id, actor: 'system', to_status: 'CONFIRMED' } });
            await tx.booking_financial_events.create({ data: { booking_id: flight.id, provider: 'test', event_type: 'payment', currency: 'USD', amount: 125 } });
            await tx.email_logs.createMany({ data: [flight.id, randomUUID()].map(booking_id => ({
                booking_id, recipient: 'private@example.test', subject: 'Private subject', email_type: 'ticketed', status: 'sent', sent_at: new Date(),
            })) });
            const history = await bookingHistory('flight_bookings', flight.id);
            const labels = history.events.map(e => e.label);
            expect(labels).toEqual(expect.arrayContaining(['Flight booking created', 'Payment recorded', 'Email sent', 'CONFIRMED', 'Checkout started']));
            expect(labels.filter(l => l === 'Email sent')).toHaveLength(1);
            expect(labels).not.toContain('Ticket issued');
            expect(history.undated.map(e => e.label)).toEqual(['Ticket issued']);
            expect(JSON.stringify(history)).not.toMatch(/private@example|Private subject|test-document/);
            expect(history.events.map(e => +new Date(e.at))).toEqual(history.events.map(e => +new Date(e.at)).sort((a, b) => a - b));

            await tx.booking_sessions.create({ data: sessionData });
            expect((await bookingHistory('flight_bookings', flight.id)).events.map(e => e.label)).not.toContain('Checkout started');
            await tx.flight_bookings.update({ where: { id: flight.id }, data: { session_id: checkout.id, ticket_numbers: [], status: 'awaiting_ticket' } });
            const direct = await bookingHistory('flight_bookings', flight.id);
            expect(direct.events.map(e => e.label)).toContain('CONFIRMED');
            expect(direct.undated).toEqual([]);
            throw rollback;
        })).rejects.toBe(rollback);
    });
});
