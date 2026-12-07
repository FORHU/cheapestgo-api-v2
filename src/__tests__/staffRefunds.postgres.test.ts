import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';
import { prisma } from '@/lib/prisma';
import { sessionTokens } from '@/lib/auth/staffSessions';
import { errorMiddleware } from '@/middleware/error.middleware';
import { recordProviderRefund } from '@/services/staffRefunds.service';
import admin from '@/routes/admin.route';
import audit from '@/routes/admin-audit.route';

vi.mock('@/lib/prisma', async () => {
    const { PrismaClient } = await import('@prisma/client');
    return { prisma: new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL }) };
});
vi.mock('@/lib/redis', () => ({ redis: { get: async () => null } }));
const provider = vi.hoisted(() => ({ create: vi.fn(), retrieve: vi.fn(), list: vi.fn() }));
vi.mock('@/lib/stripe', () => ({
    stripe: {},
    getStripe: () => ({
        paymentIntents: { retrieve: provider.retrieve },
        refunds: { create: provider.create, list: provider.list },
    }),
}));

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('staff refund HTTP workflow in PostgreSQL', () => {
    const ids = { payment: `pi_${randomUUID()}`, refund: randomUUID(), reference: `AIR-${randomUUID()}` };
    const users: string[] = [];
    let booking: string, chat: string, server: Server, origin: string;
    let agent: string, other: string, finance: string, administrator: string, administratorId: string;
    const reason = 'Return the unused seat fee';
    async function account(role: string) {
        const user = await prisma.users.create({ data: { role, email: `${randomUUID()}@example.test` } });
        users.push(user.id);
        const session = await prisma.staff_sessions.create({
            data: { user_id: user.id, expires_at: new Date(Date.now() + 600000) },
        });
        return { id: user.id, cookie: `access_token=${sessionTokens(user, session.id).accessToken}` };
    }
    function call(path: string, cookie: string, body?: unknown) {
        return fetch(origin + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { cookie, 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    }
    function requestBody(id = ids.refund) {
        return {
            requestId: id,
            target: { conversationId: chat, reference: ids.reference },
            currency: 'USD',
            amount: '12.50',
            reason,
        };
    }
    const base = '/admin/refunds';
    const refundPath = `${base}/${ids.refund}`;
    beforeAll(async () => {
        const [a, b, f, ad] = await Promise.all(
            ['support_agent', 'support_agent', 'finance_manager', 'admin'].map(account),
        );
        [agent, other, finance, administrator] = [a.cookie, b.cookie, f.cookie, ad.cookie];
        administratorId = ad.id;
        const customer = await prisma.users.create({ data: { email: `${randomUUID()}@example.test` } });
        users.push(customer.id);
        booking = (
            await prisma.flight_bookings.create({
                data: {
                    user_id: customer.id,
                    booking_reference: ids.reference,
                    total_price: 50,
                    payment_intent_id: ids.payment,
                    pnr: 'PNR117',
                    provider: 'test',
                },
                select: { id: true },
            })
        ).id;
        chat = (await prisma.support_conversations.create({ data: { user_id: customer.id, assigned_admin_id: a.id } }))
            .id;
        await prisma.support_conversation_bookings.create({
            data: { conversation_id: chat, booking_reference: ids.reference },
        });
        provider.retrieve.mockResolvedValue({
            id: ids.payment,
            currency: 'usd',
            latest_charge: { amount_captured: 5000, amount_refunded: 1000 },
        });
        const app = express();
        app.use(express.json(), cookieParser());
        app.use('/admin/audit-logs', audit);
        app.use('/admin', admin);
        app.use(errorMiddleware);
        await new Promise<void>((done) => {
            server = app.listen(0, '127.0.0.1', done);
        });
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
        if (server) await new Promise<void>((done) => server.close(() => done()));
        if (booking) {
            await prisma.staff_refunds.deleteMany({ where: { booking_id: booking } });
            await prisma.flight_bookings.deleteMany({ where: { id: booking } });
        }
        if (chat) await prisma.support_conversations.deleteMany({ where: { id: chat } });
        await prisma.users.deleteMany({ where: { id: { in: users } } });
        await prisma.$disconnect();
    });

    it('enforces the role and booking scope on direct HTTP requests', async () => {
        expect((await call(base, '', requestBody())).status).toBe(401);
        expect((await call(base, other, requestBody())).status).toBe(403);
        expect(
            (await call(base, agent, { ...requestBody(), target: { bookingId: booking, source: 'flight_bookings' } }))
                .status,
        ).toBe(403);
        expect(
            (await call(base, agent, { ...requestBody(), target: { conversationId: chat, reference: 'unlinked' } }))
                .status,
        ).toBe(403);
        expect((await call(base, agent)).status).toBe(403);
        expect((await call(refundPath + '/approve', agent, {})).status).toBe(403);
        expect((await call(refundPath + '/execute', agent, { attempt: 0 })).status).toBe(403);
        expect((await call('/admin/stripe', administrator, { bookingId: booking })).status).toBe(409);
        expect((await call(base, agent, { ...requestBody(), amount: '40.01' })).status).toBe(409);
        expect((await call(base, agent, { ...requestBody(), currency: 'EUR' })).status).toBe(409);
        expect(provider.create).not.toHaveBeenCalled();
        await vi.waitFor(async () => {
            const refusals = await call(`/admin/audit-logs?resource=${ids.refund}&action=permission_refused`, administrator);
            expect(await refusals.json()).toMatchObject({ items: expect.arrayContaining([
                expect.objectContaining({ targetId: refundPath + '/approve', details: {
                    permission: 'payments.refund.approve', reason: 'permission', role: 'support_agent',
                } }),
            ]) });
        });
    });

    it('persists one partial refund for duplicate requests and executes only after a single approval', async () => {
        const body = requestBody();
        const results = await Promise.all([call(base, agent, body), call(base, agent, body)]);
        for (const res of results)
            expect(await res.json()).toMatchObject({ id: ids.refund, status: 'requested', amount: '12.50' });
        expect((await call(base, agent, { ...body, reason: 'different refund' })).status).toBe(409);
        expect((await call(refundPath + '/execute', finance, { attempt: 0 })).status).toBe(409);
        expect(await (await call(refundPath + '/approve', finance, {})).json()).toMatchObject({ status: 'approved' });
        expect(await (await call(refundPath + '/approve', administrator, {})).json()).toMatchObject({
            status: 'approved',
        });
        const response = {
            id: 're_' + ids.refund,
            currency: 'usd',
            amount: 1250,
            payment_intent: ids.payment,
            metadata: { staffRefundId: ids.refund, attempt: '1' },
            status: 'pending' as const,
        };
        const issued = new Map<string, typeof response>();
        provider.create.mockImplementation(async (params, options) => {
            expect(params).toMatchObject({ payment_intent: ids.payment, amount: 1250, metadata: response.metadata });
            issued.set(options.idempotencyKey, response);
            return response;
        });
        const executed = await Promise.all([
            call(refundPath + '/execute', administrator, { attempt: 0 }),
            call(refundPath + '/execute', administrator, { attempt: 0 }),
        ]);
        for (const res of executed)
            expect(await res.json()).toMatchObject({ status: 'pending', providerReference: response.id });
        expect(issued.size).toBe(1);
        await recordProviderRefund({ ...response, status: 'succeeded' });
        await recordProviderRefund(response);
        expect(await (await call(refundPath + '/execute', administrator, { attempt: 0 })).json()).toMatchObject({
            status: 'complete',
        });
        const history = (await (
            await call(`/admin/bookings/flight_bookings/${booking}/history`, administrator)
        ).json()) as { events: unknown[] };
        expect(history.events).toContainEqual(
            expect.objectContaining({ label: 'Staff refund · complete', detail: expect.stringContaining(reason) }),
        );
        const logs = await prisma.admin_audit_log.findMany({
            where: { target_id: ids.refund },
            orderBy: { created_at: 'asc' },
        });
        expect(logs.map((r) => [r.action, r.actor_role, r.reason])).toEqual([
            ['refund_requested', 'support_agent', reason],
            ['refund_approved', 'finance_manager', reason],
            ['refund_execution_started', 'admin', reason],
            ['refund_pending', 'stripe', reason],
            ['refund_complete', 'stripe', reason],
        ]);
        const from = logs[0].created_at.toISOString().slice(0, 10);
        const to = logs[logs.length - 1].created_at.toISOString().slice(0, 10);
        const search = `resource=${booking}&action=refund_execution_started&from=${from}&to=${to}`;
        const list = await call(`/admin/audit-logs?${search}`, administrator);
        const report = await call(`/admin/audit-logs/export?${search}`, administrator);
        const { items } = await list.json() as { items: unknown[] };
        expect(items).toEqual([expect.objectContaining({
            actorRole: 'admin', adminId: administratorId, targetId: ids.refund, reason,
            previousValue: { status: 'approved' }, newValue: { status: 'processing' },
        })]);
        expect(await report.json()).toEqual(items);
        expect((await call(`/admin/audit-logs/export?${search}`, agent)).status).toBe(403);
    });

    it('retries an uncertain response with the same key and a confirmed failure with a new attempt', async () => {
        const id = randomUUID(),
            path = `${base}/${id}`;
        const body = { ...requestBody(id), target: { source: 'flight_bookings', bookingId: booking } };
        expect((await call(base, administrator, body)).status).toBe(200);
        expect((await call(path + '/approve', administrator, {})).status).toBe(200);
        const keys: string[] = [];
        const response = {
            id: 're_' + id,
            currency: 'usd',
            amount: 1250,
            payment_intent: ids.payment,
            metadata: { staffRefundId: id, attempt: '1' },
            status: 'failed' as const,
            failure_reason: 'declined',
        };
        provider.create
            .mockImplementationOnce(async (_, options) => {
                keys.push(options.idempotencyKey);
                throw new Error('lost response');
            })
            .mockImplementationOnce(async (_, options) => {
                keys.push(options.idempotencyKey);
                return response;
            })
            .mockImplementationOnce(async (_, options) => {
                keys.push(options.idempotencyKey);
                return {
                    ...response,
                    id: response.id + '_retry',
                    metadata: { staffRefundId: id, attempt: '2' },
                    status: 'succeeded',
                };
            });
        const execute = async (attempt: number) => (await call(path + '/execute', finance, { attempt })).json();
        expect(await execute(0)).toMatchObject({ status: 'processing', attempt: 1 });
        expect(await execute(1)).toMatchObject({ status: 'failed', failureReason: 'declined' });
        expect(await execute(0)).toMatchObject({ status: 'failed' });
        expect(await (await call(base + '?status=failed', finance)).json()).toMatchObject({
            items: expect.arrayContaining([expect.objectContaining({ id })]),
        });
        expect(await execute(1)).toMatchObject({ status: 'complete', attempt: 2 });
        expect(keys[0]).toBe(keys[1]);
        expect(keys[2]).not.toBe(keys[1]);
        await recordProviderRefund(response);
        expect(await execute(1)).toMatchObject({ status: 'complete', attempt: 2 });
    });

    it('reconciles an expired Stripe key without submitting another refund', async () => {
        const id = randomUUID(),
            path = `${base}/${id}`;
        expect((await call(base, agent, requestBody(id))).status).toBe(200);
        await call(path + '/approve', finance, {});
        provider.create.mockRejectedValueOnce(new Error('lost response'));
        const before = provider.create.mock.calls.length;
        await call(path + '/execute', finance, { attempt: 0 });
        await prisma.staff_refunds.update({
            where: { id },
            data: { attempt_started_at: new Date(Date.now() - 86400000) },
        });
        provider.list.mockReturnValueOnce([]).mockReturnValueOnce([
            {
                id: 're_' + id,
                amount: 1250,
                currency: 'usd',
                payment_intent: ids.payment,
                metadata: { staffRefundId: id, attempt: '1' },
                status: 'succeeded',
            },
        ]);
        expect((await call(path + '/execute', finance, { attempt: 1 })).status).toBe(409);
        expect(await (await call(path + '/execute', finance, { attempt: 1 })).json()).toMatchObject({
            status: 'complete',
            attempt: 1,
        });
        expect(provider.create.mock.calls.length - before).toBe(1);
    });
});
