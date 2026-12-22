import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { emitEvent, operationalEvents, type Level } from '@/lib/observability/events';
import webhookRoutes from '@/routes/webhooks.route';

it('projects known primitives only, including for exceptions and nested or newly introduced fields', () => {
    const seen: unknown[] = [];
    const capture = (entry: unknown) => { seen.push(entry); };
    operationalEvents.subscribe(capture);
    try {
        const fields = { status: 500, headers: { authorization: 'MARKER' }, breadcrumbs: [new Error('MARKER')], url: '/?q=MARKER', futureField: 'MARKER' };
        for (const level of ['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const) {
            emitEvent(level, 'webhook.invalid', fields);
            expect(seen.at(-1)).toEqual({ level, name: 'webhook.invalid', status: 500 });
        }
        emitEvent('MARKER' as Level, 'webhook.invalid', fields);
        expect(seen).toHaveLength(5);
    } finally { operationalEvents.unsubscribe(capture); }
});

it('receives a real supplier callback and exports only its classification', async () => {
    const seen: unknown[] = [];
    const capture = (entry: unknown) => { seen.push(entry); };
    operationalEvents.subscribe(capture);
    const app = express().use('/webhooks', webhookRoutes);
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}/webhooks/mystifly-callback?key=URL_MARKER`, {
            method: 'POST', headers: { authorization: 'Bearer TOKEN_MARKER' },
            body: new URLSearchParams({ 'details[items][]': 'BODY_MARKER', password: 'PASSWORD_MARKER' }),
        });
        expect(response.status).toBe(200);
        expect(seen).toEqual([{ level: 'WARN', name: 'webhook.invalid' }]);
    } finally {
        operationalEvents.unsubscribe(capture);
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
