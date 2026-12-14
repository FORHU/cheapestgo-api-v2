import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { instrumentRequests, completedRequests } from '@/lib/observability/request';
import { openEventStream } from '@/lib/support/stream';

vi.mock('@/lib/support/events', () => ({ subscribe: async () => () => {}, onStaffSessionEnd: vi.fn() }));
vi.mock('@/lib/auth/staffSessions', () => ({ sessionIsActive: vi.fn() }));
vi.mock('@/lib/auth/sessionRevocation', () => ({ isRevoked: vi.fn() }));

it('measures the live inbox when it is ready and preserves premature disconnects', async () => {
    const app = express(),
        route = express.Router();
    let closeEarly!: () => void;
    const waiting = new Promise<void>((resolve) => {
        closeEarly = resolve;
    });
    route.get('/stream', (req, res) => {
        if (req.query.wait) {
            closeEarly();
            return;
        }
        void openEventStream(res, { conversationId: null });
    });
    app.use(instrumentRequests([['/api/v2/admin/support', route]]));
    app.use('/api/v2/admin/support', route);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/v2/admin/support/stream';
    const statuses: number[] = [];
    const listener = (event: unknown) => statuses.push((event as { status: number }).status);
    completedRequests.subscribe(listener);
    try {
        const opened = new AbortController();
        const stream = await fetch(url, { signal: opened.signal });
        const frame = await stream.body!.getReader().read();
        expect(new TextDecoder().decode(frame.value)).toContain('event: open');
        opened.abort();
        await vi.waitFor(() => expect(statuses).toEqual([200]));
        const early = new AbortController();
        const pending = fetch(url + '?wait=1', { signal: early.signal }).catch(() => undefined);
        await waiting;
        early.abort();
        await pending;
        await vi.waitFor(() => expect(statuses).toEqual([200, 499]));
    } finally {
        completedRequests.unsubscribe(listener);
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
