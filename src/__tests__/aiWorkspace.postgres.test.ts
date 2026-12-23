import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/prisma';
import { adminAi, internalAi } from '@/routes/ai-workspace.route';
import type { routingRules, usageReport } from '@/services/aiWorkspace.service';
import { errorMiddleware } from '@/middleware/error.middleware';

vi.mock('@/config', () => ({ config: { JWT_SECRET: 'test', CHAT_WONDER_API_KEY: 'service-test', CHAT_WONDER_MODEL: 'default-model' } }));
vi.mock('@/lib/prisma', async () => {
    const { PrismaClient } = await import('@prisma/client');
    return { prisma: new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL }) };
});
vi.mock('@/lib/auth/sessionRevocation', () => ({ isRevoked: async () => false }));
vi.mock('@/lib/auth/staffSessions', () => ({ sessionIsActive: async () => true }));

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('AI workspace routes against PostgreSQL', () => {
    const tag = randomUUID(), email = tag + '@example.test';
    const actor = randomUUID(), agent = randomUUID();
    const persona = 'travel_' + tag;
    const data = { turnId: tag, conversationId: tag, bookingId: 'booking-' + tag, persona,
        routingMode: 'manual', modelUsed: 'model-a', decisionSource: 'manual', provider: 'test', brand: 'AirangGo',
        inputTokens: 15, cachedInputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.02, success: true,
        createdAt: '2026-12-15T12:00:00Z', extraFutureField: true };
    const service = { 'x-api-key': 'service-test' };
    const session = (id: string) => ({ Authorization: 'Bearer ' + jwt.sign({ sub: id, email, sid: tag, role: 'admin' }, 'test') });
    let base: string, server: Server;
    function call(method: string, path: string, headers: Record<string,string> = {}, body?: unknown) {
        return fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers },
            body: body ? JSON.stringify(body) : undefined });
    }
    beforeAll(async () => {
        await prisma.users.createMany({ data: [{ id: actor, email, role: 'admin' }, { id: agent, email: agent+'@example.test', role: 'support_agent' }] });
        const app = express();
        app.use(express.json()); app.use('/admin', adminAi); app.use('/internal', internalAi); app.use(errorMiddleware);
        await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', r); });
        base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    });
    afterAll(async () => {
        if (server) await new Promise<void>(r => server.close(() => r()));
        await prisma.llm_usage.deleteMany({ where: { persona } });
        await prisma.persona_routing_override.deleteMany({ where: { persona } });
        await prisma.users.deleteMany({ where: { id: { in: [actor, agent] } } });
        await prisma.$disconnect();
    });
    it('restricts every staff operation and both service endpoints', async () => {
        for (const path of ['/admin/persona-routing', '/admin/ai-usage']) {
            expect((await call('GET', path)).status).toBe(401);
            expect((await call('GET', path, session(agent))).status).toBe(403);
        }
        expect((await call('PATCH','/admin/persona-routing/' + persona, session(agent), {})).status).toBe(403);
        expect((await call('POST','/admin/ai-preview', session(agent), {})).status).toBe(403);
        expect((await call('GET','/internal/persona-routing', session(actor))).status).toBe(401);
        expect((await call('POST','/internal/llm-usage', { 'x-api-key':'wrong' }, data)).status).toBe(401);
    });
    it('audits both manual and automatic routing and exposes only the rules to the service', async () => {
        const path = '/admin/persona-routing/' + persona;
        expect((await call('PATCH', path, session(actor), { routingMode:'manual', toolOverrides:{} })).status).toBe(422);
        const manual = { routingMode:'manual', pinnedModel:'model-a', toolOverrides:{ search_hotels:'model-b' } };
        const saved = await call('PATCH', path, session(actor), manual);
        expect(saved.status).toBe(200); expect(await saved.json()).toMatchObject({ ...manual, updatedBy:email });
        const read = await (await call('GET','/internal/persona-routing', service)).json() as { items: Awaited<ReturnType<typeof routingRules>> };
        expect(read.items.find((r: { persona:string }) => r.persona === persona)).toEqual({ persona, ...manual });
        expect((await call('PATCH', path, session(actor), { routingMode:'auto', toolOverrides:{} })).status).toBe(200);
        const audit = await prisma.admin_audit_log.findMany({ where:{ target_id:persona }, orderBy:{created_at:'asc'} });
        expect(audit).toHaveLength(2);
        expect(audit[1]).toMatchObject({ admin_id:actor, previous_value:manual, new_value:{ routingMode:'auto', pinnedModel:null } });
    });
    it('deduplicates deliveries and applies every report filter before totals and latest turns', async () => {
        expect((await call('POST','/internal/llm-usage', service, data)).status).toBe(201);
        expect((await call('POST','/internal/llm-usage', service, data)).status).toBe(200);
        for (const change of [{}, { brand:'CheapestGo' }, { modelUsed:'other' }, { routingMode:'auto' },
            { decisionSource:'tool' }, { createdAt:'2027-01-01T00:00:00Z' }]) {
            expect((await call('POST','/internal/llm-usage', service, { ...data, ...change, turnId:randomUUID() })).status).toBe(201);
        }
        const path = '/admin/ai-usage?from=2026-12-01&to=2026-12-31&persona=' + persona + '&model=model-a&mode=manual&source=manual&brand=AirangGo';
        const report = await (await call('GET', path, session(actor))).json() as Awaited<ReturnType<typeof usageReport>>;
        expect(report.totals).toMatchObject({ turns:2, tokens:40, cost:0.04, sessions:1, bookings:1, costPerSession:0.04, costPerBooking:0.04 });
        expect(report.recent).toHaveLength(2); expect(report.models).toEqual([{ model:'model-a', turns:2, cost:0.04 }]);
        await call('POST','/internal/llm-usage', service, { ...data, turnId:randomUUID(), estimatedCostUsd:null });
        const partial = await (await call('GET', path, session(actor))).json() as Awaited<ReturnType<typeof usageReport>>;
        expect(partial.totals).toMatchObject({ missingCosts:1, costPerBooking:null });
    });
});
