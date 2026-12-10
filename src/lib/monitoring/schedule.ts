import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { channel } from 'node:diagnostics_channel';
import { requestContext } from '@/lib/observability/request';

export function schedule() {
    return readFileSync('docker/cron/crontab', 'utf8')
        .split(/\r?\n/)
        .flatMap((line) => {
            const match = line.match(
                /^\s*([\d*/,-]+(?:\s+[\d*/,-]+){4})\s+curl\s+.*?\$APP_URL(\/api\/v2\/(?:cron|internal)\/[a-z0-9-]+)/,
            );
            return match ? [{ schedule: match[1].replace(/\s+/g, ' '), endpoint: match[2] }] : [];
        });
}
export const retryEvents = channel('cheapestgo.queue.retry');
export const attemptKey = (kind: string, id: string) =>
    createHash('sha256').update(`${kind}:${id}`).digest('hex').slice(0, 24);
export function webhookDelivery(source: string, id: unknown) {
    const ctx = requestContext.getStore();
    if (ctx && typeof id === 'string' && id.length <= 200) ctx.deliveryKey = attemptKey(source, id);
}
export function scheduledRequest(marker: unknown) {
    const ctx = requestContext.getStore();
    if (ctx && marker === 'supercronic') ctx.scheduled = true;
}
export function queueRetry(id: string, outcome: 'failed' | 'succeeded' | 'skipped', start: number) {
    retryEvents.publish({ key: attemptKey('email', id), outcome, duration: performance.now() - start });
}

/** Latest scheduled UTC minute in the sidecar's cron dialect. Unknown expressions remain unclassified. */
export function lastScheduled(expression: string, before: number): string | null {
    const fields = expression.split(' ');
    if (fields.length !== 5 || fields.some((f) => !/^(?:\*|\*\/[1-9]\d*|\d+)$/.test(f))) return null;
    const accepts = (field: string, value: number) =>
        field === '*' || (field.startsWith('*/') ? value % Number(field.slice(2)) === 0 : Number(field) === value);
    const day = new Date(before);
    day.setUTCHours(0, 0, 0, 0);
    for (let i = 0; i < 63; i++, day.setUTCDate(day.getUTCDate() - 1)) {
        if (
            !accepts(fields[2], day.getUTCDate()) ||
            !accepts(fields[3], day.getUTCMonth() + 1) ||
            !accepts(fields[4], day.getUTCDay())
        )
            continue;
        for (let hour = 23; hour >= 0; hour--)
            if (accepts(fields[1], hour)) {
                for (let minute = 59; minute >= 0; minute--)
                    if (accepts(fields[0], minute)) {
                        const candidate = day.getTime() + (hour * 60 + minute) * 60000;
                        if (candidate <= before) return new Date(candidate).toISOString();
                    }
            }
    }
    return null;
}
