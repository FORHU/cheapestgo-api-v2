import express, { type RequestHandler } from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import router from '@/routes/support.route';
import { SupportService } from '@/services/support.service';
import { publish, resetSupportEvents } from '@/lib/support/events';

// Loop PostgreSQL notifications back through the real encoder, listener and SSE route.
const bus = vi.hoisted(() => ({ receive: (_payload: string) => {} }));
vi.mock('postgres', () => ({ default: () => ({
    listen: async (_channel: string, handler: typeof bus.receive) => { bus.receive = handler; },
    end: async () => {},
}) }));
vi.mock('@/lib/prisma', () => ({ prisma: {
    $executeRaw: async (query: { values: [string, string] }) => bus.receive(query.values[1]),
} }));
vi.mock('@/middleware/auth.middleware', () => ({
    requireAuth: ((req, _res, next) => {
        Object.assign(req, { user: { sub: 'customer' } });
        next();
    }) satisfies RequestHandler,
}));
vi.mock('@/repositories/support.repository', () => ({ SupportRepository: class {
    findLatestByUser(user: string) {
        return user === 'customer' ? { id: 'own-chat', status: 'human_active', locale: 'ko',
            reference: 'CS-TEST', created_at: new Date(), last_message_at: new Date() } : null;
    }
    listMessages() { return []; }
    attachmentsByMessage() { return new Map(); }
    findById() { return { assigned_admin_id: 'agent' }; }
    setStatus() {}
} }));

it('streams staff resolution to the matching customer and keeps staff-only changes private', async () => {
    const server = express().use('/support', router).listen(0, '127.0.0.1');
    const controller = new AbortController();
    try {
        await once(server, 'listening');
        const response = await fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/support/stream', { signal: controller.signal });
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        expect((await reader.read()).value).toContain('event: open');
        const service = new SupportService();
        const actor = { id: 'agent', role: 'admin' };
        await service.resolve(actor, 'other-chat');
        await publish({ conversationId: 'own-chat', messageId: null }); // Assignment change.
        await service.resolve(actor, 'own-chat');
        await publish({ conversationId: 'own-chat', messageId: 'last-message' });

        let frames = '';
        while (!frames.includes('last-message')) frames += (await reader.read()).value;
        const changes = frames.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
        expect(changes).toEqual([
            { conversationId: 'own-chat', messageId: null, status: 'resolved' },
            { conversationId: 'own-chat', messageId: 'last-message' },
        ]);
    } finally {
        controller.abort();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await resetSupportEvents();
    }
});
