import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { sessionTokens } from '@/lib/auth/staffSessions';
import { prisma } from '@/lib/prisma';
import support from '@/routes/admin-support.route';
import customerSupport from '@/routes/support.route';
import audit from '@/routes/admin-audit.route';
import { errorMiddleware } from '@/middleware/error.middleware';
import { SupportService } from '@/services/support.service';
import { SupportRepository } from '@/repositories/support.repository';
import type { createEscalation, departmentQueue } from '@/services/supportEscalations.service';

type Case = Awaited<ReturnType<typeof createEscalation>>['item'];
type Queue = Awaited<ReturnType<typeof departmentQueue>>;
type Transcript = { messages: { id: string; body: string; notice: string | null }[] };

async function data<T>(response: Response | Promise<Response>) {
    const res = await response;
    expect(res.ok).toBe(true);
    return (await res.json() as { data: T }).data;
}

vi.mock('@/lib/prisma', async () => {
    const { PrismaClient } = await import('@prisma/client');
    return { prisma: new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL }) };
});
vi.mock('@/lib/redis', () => ({ redis: { get: async () => null } }));

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('department escalations in PostgreSQL', () => {
    const users: string[] = [];
    const chats: string[] = [];
    let server: Server;
    let origin: string;
    beforeAll(async () => {
        const app = express();
        app.use(express.json(), cookieParser());
        app.use('/admin/support', support);
        app.use('/support', customerSupport);
        app.use('/audit', audit);
        app.use(errorMiddleware);
        await new Promise<void>(done => { server = app.listen(0, '127.0.0.1', done); });
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
        await new Promise<void>(done => server.close(() => done()));
        await prisma.support_conversations.deleteMany({ where: { id: { in: chats } } });
        await prisma.users.deleteMany({ where: { id: { in: users } } });
        await prisma.$disconnect();
    });
    async function account(role: string) {
        const user = await prisma.users.create({ data: { role, email: `${randomUUID()}@example.test` } });
        users.push(user.id);
        const session = role === 'user' ? null : await prisma.staff_sessions.create({
            data: { user_id: user.id, expires_at: new Date(Date.now() + 60_000) },
        });
        return { id: user.id, cookie: `access_token=${sessionTokens(user, session?.id).accessToken}` };
    }
    function request(path: string, cookie: string, body?: unknown) {
        return fetch(origin + path, { method: body === undefined ? 'GET' : 'POST',
            headers: { cookie, 'content-type': 'application/json', 'user-agent': 'escalation-integration' },
            body: body === undefined ? undefined : JSON.stringify(body) });
    }

    it('shows historical customer questions in English, recovers missed work and retries only the selected message', async () => {
        const [agent, customer] = await Promise.all(['support_agent', 'user'].map(account));
        const chat = await prisma.support_conversations.create({ data: { user_id: customer.id, locale: 'zh', source_brand: 'AirangGo' } });
        chats.push(chat.id);
        const thread = `/admin/support/conversations/${chat.id}`;
        const seed = (body: string, status: string | null, sender = 'guest') => prisma.support_messages.create({
            data: { conversation_id: chat.id, body, sender_type: sender, translation_status: status,
                translated_lang: status ? 'en' : null, created_at: new Date('2026-01-01T10:00:00Z') },
        });
        const preset = await seed('支付出现问题', 'untranslated');
        const missed = await seed('予約確認が届きません', null);
        const english = await seed('Can I change my dates?', null);
        const custom = await seed('可以更改我的日期吗？', 'untranslated');
        const note = await seed('Support follow-up', null, 'agent');
        const reader = () => data<{ messages: Record<string, unknown>[] }>(request(thread, agent.cookie));
        const retry = (id: string) => thread + '/messages/' + id + '/translation';
        vi.stubEnv('TRANSLATION_BASE_URL', '');
        vi.stubEnv('CHAT_WONDER_API_URL', '');
        try {
            expect((await request(thread + '?brand=CheapestGo', agent.cookie)).status).toBe(404);
            expect((await request(thread + '?brand=AirangGo', agent.cookie)).status).toBe(200);
            expect((await reader()).messages).toContainEqual(expect.objectContaining({
                id: preset.id, body: '支付出现问题', translatedBody: 'A payment problem', translationStatus: 'translated',
            }));
            const posted = await data<{ id: string }>(request(`/support/conversation/${chat.id}/messages`, customer.cookie, { body: '결제 문제가 있어요' }));
            await vi.waitFor(async () => expect((await prisma.support_messages.findUniqueOrThrow({ where: { id: posted.id } })).translated_body).toBe('A payment problem'));
            await new SupportService().resumeStalledTranslations();
            expect((await prisma.support_messages.findUniqueOrThrow({ where: { id: missed.id } })).translated_body).toBe("Where's my confirmation?");
            expect((await prisma.support_messages.findUniqueOrThrow({ where: { id: english.id } })).translation_status).toBeNull();
            expect((await request(retry(custom.id), customer.cookie, {})).status).toBe(403);
            expect((await request(retry(note.id), agent.cookie, {})).status).toBe(404);
            expect((await request(retry(custom.id).replace(chat.id, randomUUID()), agent.cookie, {})).status).toBe(404);
            expect((await request(retry(custom.id), agent.cookie, {})).status).toBe(503);
            expect((await reader()).messages).toContainEqual(expect.objectContaining({ id: custom.id, needsEnglishTranslation: true }));
            await prisma.support_messages.update({ where: { id: custom.id }, data: {
                translation_status: 'translated', translated_lang: 'en', translated_body: '能改我的日期吗？',
            } });
            expect((await reader()).messages).toContainEqual(expect.objectContaining({
                id: custom.id, translatedBody: null, translationStatus: 'untranslated', needsEnglishTranslation: true,
            }));

            // Let local requests reach the API normally. Only the translator's two URLs are stubbed.
            const network = globalThis.fetch;
            let calls = 0;
            vi.stubEnv('CHAT_WONDER_API_URL', 'https://translations.test');
            vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
                if (String(url) === 'https://translations.test/session-id') return Response.json({ session_id: 'test' });
                if (String(url) === 'https://translations.test/chat') {
                    calls++;
                    return Response.json({ response: 'Can I change my dates?' });
                }
                return network(url, init);
            });
            expect((await request(retry(custom.id), agent.cookie, {})).status).toBe(200);
            expect((await request(retry(custom.id), agent.cookie, {})).status).toBe(200);
            expect(calls).toBe(1);
            expect((await reader()).messages).toContainEqual(expect.objectContaining({
                id: custom.id, body: custom.body, translatedBody: 'Can I change my dates?', translatedLang: 'en',
            }));
            const overlap = await seed('예약 확인서가 안 왔어요', 'pending');
            const repository = new SupportRepository();
            await repository.settleUntranslated(overlap.id);
            expect(await repository.settleTranslated(overlap.id, 'My confirmation has not arrived.', 'en')).toBe(true);
            await repository.settleUntranslated(overlap.id);
            expect(await repository.settleTranslated(overlap.id, 'Another rendering', 'en')).toBe(false);
            expect((await reader()).messages).toContainEqual(expect.objectContaining({
                id: overlap.id, translatedBody: 'My confirmation has not arrived.',
            }));
        } finally {
            vi.restoreAllMocks();
            vi.unstubAllEnvs();
        }
    });

    it('routes private handoffs to each department, records transitions once and preserves the customer conversation', async () => {
        const [agent, manager, finance, ops, customer, admin] = await Promise.all(
            ['support_agent', 'support_manager', 'finance_manager', 'operations_manager', 'user', 'admin'].map(account));
        const chat = await prisma.support_conversations.create({ data: { user_id: customer.id, status: 'ai_active' } });
        chats.push(chat.id);
        const thread = `/admin/support/conversations/${chat.id}`;
        const history = thread + '/escalations';
        const queue = '/admin/support/escalations';
        expect((await request('/support/conversation/escalate', customer.cookie, {})).status).toBe(200);
        const before = (await data<Transcript>(request('/support/conversation', customer.cookie))).messages;
        expect(before).toContainEqual(expect.objectContaining({ notice: expect.stringMatching(/^asked_for_person/) }));
        expect(await prisma.support_escalations.count({ where: { conversation_id: chat.id } })).toBe(0);
        await prisma.support_conversations.update({ where: { id: chat.id }, data: { assigned_admin_id: agent.id } });
        const input = { department: 'finance', reason: 'Check settlement with accounting.' };
        expect((await request(history, '', input)).status).toBe(401);
        expect((await request(history, customer.cookie, input)).status).toBe(403);
        expect((await request(history, manager.cookie, input)).status).toBe(403);
        expect((await request(history, agent.cookie, { ...input, reason: '  ' })).status).toBe(422);
        expect((await request(thread, finance.cookie)).status).toBe(403);
        const creates = await Promise.all([request(history, agent.cookie, input), request(history, agent.cookie, input)]);
        expect(creates.map(r => r.status).sort()).toEqual([200, 201]);
        const item = await data<Case>(creates[0]);
        expect((await request(history, agent.cookie, { ...input, reason: 'Different reason' })).status).toBe(409);
        expect((await request(queue, agent.cookie)).status).toBe(403);
        expect((await data<Queue>(request(queue, finance.cookie))).items).toContainEqual(item);
        expect((await data<Queue>(request(queue, ops.cookie))).items).not.toContainEqual(item);
        expect((await request(`${queue}/${item.id}/handle`, ops.cookie, {})).status).toBe(404);
        expect((await data<{ canWrite: boolean }>(request(thread, finance.cookie))).canWrite).toBe(false);
        expect((await request('/admin/support/conversations', finance.cookie)).status).toBe(403);
        expect((await request(thread + '/messages', finance.cookie, { body: 'reply' })).status).toBe(403);
        expect((await request(thread + '/notes', finance.cookie)).status).toBe(403);
        const file = await prisma.support_message_attachments.create({ data: { conversation_id: chat.id, storage_key: randomUUID(),
            content_type: 'image/png', size_bytes: 10, file_name: 'old.png', uploaded_by_type: 'guest', bytes_deleted_at: new Date() } });
        const link = '/admin/support/attachments/' + file.id;
        expect((await request(link, finance.cookie)).status).toBe(404);
        await prisma.support_message_attachments.update({ where: { id: file.id }, data: { message_id: before[0].id } });
        expect((await request(link, finance.cookie)).status).toBe(410);
        expect((await request(link, ops.cookie)).status).toBe(404);
        for (const [department, recipient] of [['support_manager', manager], ['operations', ops]] as const) {
            const result = await request(history, agent.cookie, { department, reason: `Review with ${department}` });
            expect(result.status).toBe(201);
            const row = await data<Case>(result);
            expect((await data<Queue>(request(queue, recipient.cookie))).items).toContainEqual(row);
        }
        const handled = await Promise.all([1, 2].map(() => request(`${queue}/${item.id}/handle`, finance.cookie, {})));
        expect(handled.map(r => r.status)).toEqual([200, 200]);
        const done = await data<Case>(handled[0]);
        expect(done).toMatchObject({ id: item.id, status: 'handled' });
        expect((await data<Queue>(request(queue + '?status=handled', finance.cookie))).items).toContainEqual(done);
        expect(await data<Case[]>(request(history, agent.cookie))).toContainEqual(done);
        const after = await data<Transcript>(request('/support/conversation', customer.cookie));
        expect(after.messages.map(m => m.body)).toEqual(before.map(m => m.body));
        expect(JSON.stringify(after)).not.toContain(input.reason);
        for (const [action, actor, count] of [['support_department_escalated', agent.id, 3], ['support_department_escalation_handled', finance.id, 1]] as const) {
            const logged = await (await request(`/audit?resource=${chat.id}&action=${action}`, admin.cookie)).json() as { total: number; items: unknown[] };
            expect(logged.total).toBe(count);
            expect(logged.items).toContainEqual(expect.objectContaining({ adminId: actor, reason: input.reason,
                correlationId: expect.any(String), userAgent: 'escalation-integration', targetId: chat.id }));
        }
        await prisma.support_conversations.update({ where: { id: chat.id }, data: { status: 'resolved' } });
        expect((await request(history, agent.cookie, input)).status).toBe(409);
    });
});
