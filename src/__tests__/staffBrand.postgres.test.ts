import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { listAdminBookings } from '@/repositories/adminBookings.repository';
import { listPayments } from '@/repositories/payments.repository';
import { SupportRepository } from '@/repositories/support.repository';
import { brandSalesTotals } from '@/repositories/managementReports.repository';

const state = vi.hoisted(() => ({ tx: null as Prisma.TransactionClient | null }));
vi.mock('@/lib/prisma', () => ({
    get prisma() {
        return state.tx;
    },
}));

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('staff brand scopes in PostgreSQL', () => {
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
                await tx.support_conversation_bookings.createMany({ data: ids.map((_, i) => ({
                    conversation_id: chat.id, booking_reference: tag + '-' + i,
                })) });
                expect((await desk.listLinkedBookings(chat.id, 'AirangGo')).map(b => b.bookingReference)).toEqual(
                    source_brand === 'GeomeeGo' ? [tag + '-1'] : []);
                expect(Boolean(await desk.findForStaff(chat.id, 'AirangGo'))).toBe(source_brand === 'GeomeeGo');
            }
            expect(await desk.listInbox('mine', user.id, 'AirangGo')).toHaveLength(1);
            expect((await desk.inboxCounts(user.id, 'All')).mine).toBe(2);
            expect((await desk.inboxCounts(user.id, 'CheapestGo')).mine).toBe(1);
            throw rollback;
        })).rejects.toBe(rollback);
    });
});
