import { expect, it, vi } from 'vitest';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import clientEvents from '@/routes/client-events.route';
import { recordClientEvent } from '@/lib/observability/exporter';
vi.mock('@/lib/observability/exporter', () => ({ recordClientEvent: vi.fn() }));
it('ingests only the allowlisted event and source request ID', async () => {
    const server = express().use('/events', clientEvents).listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
        const send = (event: object) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event) });
        const event = { surface: 'staff', kind: 'exception', requestId: '357ff64c-a401-4b1b-9dbd-a8b46bcad02d' };
        expect((await send({ ...event, message: 'PRIVATE' })).status).toBe(400);
        expect((await send(event)).status).toBe(204);
        expect(recordClientEvent).toHaveBeenCalledExactlyOnceWith(event);
    } finally { server.closeAllConnections(); server.close(); }
});
