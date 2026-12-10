import express from 'express';
import Stripe from 'stripe';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { completedRequests, instrumentRequests, mount } from '@/lib/observability/request';

it('preserves signed raw bytes, bounds route names and returns the browser request ID', async () => {
    const stripe = new Stripe('sk_test_local');
    const raw = '{ "type": "fixture", "id": "evt_1" }';
    const sig = stripe.webhooks.generateTestHeaderString({ payload: raw, secret: 'whsec_fixture' });
    const app = express(), hooks = express.Router(), api = express.Router(), hotels = express.Router();
    hooks.post('/stripe', express.raw({ type: 'application/json' }), (req, res) => {
        stripe.webhooks.constructEvent(req.body, req.header('stripe-signature')!, 'whsec_fixture');
        res.send(req.body);
    });
    hotels.get('/:id', (_req, res) => res.sendStatus(200));
    mount(api, '/hotels', hotels);
    app.use(instrumentRequests([['/webhooks', hooks], ['/api', api]]));
    app.use('/webhooks', hooks);
    app.use(express.json());
    app.use('/api', api);
    const events: unknown[] = [];
    const listener = (value: unknown) => { events.push(value); };
    completedRequests.subscribe(listener);
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const id = '9fac63fe-62f6-4398-aafd-1f81a061f709';
        const res = await fetch(base + '/webhooks/stripe', { method: 'POST', body: raw,
            headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig, 'X-Request-ID': id } });
        expect(await res.text()).toBe(raw);
        expect(res.headers.get('x-request-id')).toBe(id);
        await fetch(base + '/api/hotels/PRIVATE?token=PRIVATE', { headers: { 'x-request-id': 'PRIVATE' } });
        await fetch(base + '/PRIVATE');
        expect(events).toMatchObject([
            { status: 200, context: { route: '/webhooks/stripe', method: 'POST', requestId: id } },
            { status: 200, context: { route: '/api/hotels/:id' }, durationMs: expect.any(Number) },
            { status: 404, context: { route: 'unmatched' } },
        ]);
        expect(JSON.stringify(events)).not.toContain('PRIVATE');
    } finally {
        completedRequests.unsubscribe(listener);
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
