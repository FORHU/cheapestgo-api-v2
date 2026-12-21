import { Agent, request } from 'node:https';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { staffBrand } from '@/lib/admin/staffBrand';

type Source = 'loki' | 'tempo' | 'prometheus' | 'alertmanager';
export class MonitoringIdentityMissing extends Error {}
let agent: Agent | undefined;
let active = 0;
export function readerOrigin(value = process.env.MONITORING_QUERY_ORIGIN ?? 'https://monitoring-reader:8443') {
    const origin = new URL(value);
    if (
        origin.protocol !== 'https:' ||
        origin.username ||
        origin.password ||
        origin.pathname !== '/' ||
        origin.search ||
        origin.hash
    ) {
        throw new Error('Invalid monitoring reader origin');
    }
    return origin;
}
export async function readSource(source: Source, path: string, params: Record<string, string> = {}): Promise<unknown> {
    if (active >= 48) throw new Error('Monitoring busy');
    const dir = process.env.TELEMETRY_CERT_DIR ?? '/run/monitoring';
    try {
        agent ??= new Agent({
            keepAlive: true,
            maxSockets: 12,
            ca: readFileSync(join(dir, 'ca.pem')),
            cert: readFileSync(join(dir, 'cert.pem')),
            key: readFileSync(join(dir, 'key.pem')),
        });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new MonitoringIdentityMissing();
        throw error;
    }
    const url = new URL(`/${source}${path}`, readerOrigin());
    url.search = new URLSearchParams(params).toString();
    active++;
    try {
        return await new Promise((resolve, reject) => {
            const req = request(url, { agent, headers: { Accept: 'application/json' } }, (res) => {
                const chunks: Buffer[] = [];
                let size = 0;
                res.on('error', reject);
                res.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > 4 * 1024 * 1024) req.destroy(new Error('Monitoring response limit'));
                    else chunks.push(chunk);
                });
                res.on('end', () => {
                    if (source === 'tempo' && res.statusCode === 404) return resolve(null);
                    if (res.statusCode !== 200) return reject(new Error('Monitoring unavailable'));
                    try {
                        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                    } catch {
                        reject(new Error('Invalid monitoring response'));
                    }
                });
            });
            const timer = setTimeout(() => req.destroy(new Error('Monitoring deadline')), 4500);
            req.on('error', reject).on('close', () => clearTimeout(timer));
            req.end();
        });
    } finally {
        active--;
    }
}

export const ranges = { '15m': 900, '1h': 3600, '6h': 21600, '24h': 86400 };
export const rowLimit = 1000;
export const services = ['cheapestgo-api', 'cheapestgo-web', 'airanggo-web', 'cheapestgo-staff'] as const;

/**
 * Which client reported a `client.error`, as the browser or the app says it.
 *
 * Not a service: the service is always this API, which is what received the report. The
 * surface is who it happened to. It is kept separate for that reason — the local store holds
 * one process's events and the views gate on `service === 'cheapestgo-api'`, so borrowing the
 * service column for this would hide every client error behind a filter that means something
 * else.
 *
 * The route's request schema is built from this list, so the two cannot drift.
 */
export const surfaces = ['cheapestgo', 'airanggo', 'staff', 'flutter'] as const;
export const filters = z
    .object({
        range: z.enum(['15m', '1h', '6h', '24h']).default('1h'),
        brand: staffBrand.optional(),
        service: z.enum(['all', ...services]).default('all'),
        end: z.coerce.number().int().positive().optional(),
        page: z.coerce.number().int().min(1).max(100).default(1),
        pageSize: z.coerce
            .number()
            .pipe(z.union([z.literal(10), z.literal(25), z.literal(50)]))
            .default(25),
        sort: z.enum(['newest', 'oldest', 'slowest']).default('newest'),
        method: z.enum(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS', 'OTHER']).optional(),
        status: z
            .string()
            .regex(/^(?:failed|[1-5](?:xx|\d\d))$/)
            .optional(),
        endpoint: z
            .string()
            .max(160)
            .regex(/^[\w/:.[\]-]+$/)
            .optional(),
        severity: z.enum(['INFO', 'WARN', 'ERROR', 'DEBUG', 'FATAL']).optional(),
        category: z.enum(['backend', 'database', 'supplier', 'booking', 'payment', 'client']).optional(),
        search: z.string().trim().max(100).optional(),
        delivery: z
            .string()
            .regex(/^[a-f0-9]{24}$/)
            .optional(),
        trace: z
            .string()
            .regex(/^[0-9a-f]{32}$/)
            .optional(),
    })
    .strict()
    .refine((q) => (q.page - 1) * q.pageSize < rowLimit, 'Page is outside the retained results');
export type Filters = z.infer<typeof filters>;
export function bounds(q: Filters) {
    const now = Date.now(),
        end = q.end ?? now;
    if (end > now + 5000 || end < now - 86400000) throw new RangeError('Choose a recent time window');
    return { start: end - ranges[q.range] * 1000, end };
}
export const epoch = (ns: string) => Math.floor(Number(ns) / 1e6);
export const iso = (ms: number) => new Date(ms).toISOString();
export const instant = z.tuple([z.number(), z.string()]);
export const vector = z.object({
    status: z.literal('success'),
    data: z.object({
        result: z.array(
            z.object({
                metric: z.record(z.string()),
                value: instant,
            }),
        ),
    }),
});
export async function metric(source: 'loki' | 'prometheus', query: string, end: number) {
    const path = source === 'loki' ? '/loki/api/v1/query' : '/api/v1/query';
    return vector.parse(await readSource(source, path, { query, time: String(end / 1000) })).data.result;
}
