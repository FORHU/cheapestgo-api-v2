import { channel } from 'node:diagnostics_channel';

const levels = ['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const;
export const names = ['queue.retry', 'webhook.invalid', 'audit.write_failed', 'oauth.exchange_failed', 'api.health', 'api.request', 'client.error', 'supplier.attempt', 'supplier.result', 'supplier.cache', 'booking.workflow', 'error.group', 'support.stream.closed', 'support.stream.unavailable'] as const;
export type Level = typeof levels[number];
export type EventName = typeof names[number];
export interface SafeEvent { level: Level; name: EventName; status?: number }
export const operationalEvents = channel('cheapestgo.operational.events');

// Central collection subscribes only to this channel. Rebuild a flat record from known
// primitives. Never stringify caller objects, exceptions, headers, URLs or log messages.
export function emitEvent(level: Level, name: EventName, fields: { status?: unknown } = {}): void {
    if (!levels.includes(level) || !names.includes(name)) return;
    const event: SafeEvent = { level, name };
    const status = fields.status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
        event.status = status;
    }
    operationalEvents.publish(Object.freeze(event));
}
