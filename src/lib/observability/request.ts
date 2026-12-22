import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import type { RequestHandler, Response, Router } from 'express';
import { emitEvent } from './events';

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export interface RequestContext { requestId: string; traceId: string; spanId: string; start: string; route: string; method: string; errorCategory?: string; errorKind?: string; errorSite?: string; deliveryKey?: string; scheduled?: boolean; workflowId?: string; paymentKey?: string }
export const requestContext = new AsyncLocalStorage<RequestContext>();
export const completedRequests = channel('cheapestgo.request.completed');
const openingStreams = new WeakMap<Response, () => void>();
export function recordSupportStreamOpening(res: Response) {
    try { openingStreams.get(res)?.(); }
    catch { console.warn('[monitoring] Could not record the support stream opening'); }
}
const children = new WeakMap<Router, { path: string; router: Router }[]>();

// Remember the literal mount at registration. Express baseUrl contains client values
// and may already have been restored by the time an error response finishes.
export function mount(parent: Router, path: string, router: Router) {
    parent.use(path, router);
    const mounts = children.get(parent) ?? [];
    mounts.push({ path, router });
    children.set(parent, mounts);
}

function templates(prefix: string, router: Router): { prefix: string; path: string; regexp: RegExp; methods: Record<string, boolean> }[] {
    const routes = router.stack.flatMap(layer => {
        const route = layer.route;
        return typeof route?.path === 'string' ? [{ prefix, path: prefix + (route.path === '/' ? '' : route.path),
            regexp: layer.regexp, methods: (route as typeof route & { methods: Record<string, boolean> }).methods }] : [];
    });
    for (const child of children.get(router) ?? []) routes.push(...templates(prefix + child.path, child.router));
    return routes;
}

export function instrumentRequests(roots: [string, Router][]): RequestHandler {
    const routes = roots.flatMap(([prefix, router]) => templates(prefix, router));
    const methods = new Set(['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']);
    return (req, res, next) => {
        const path = req.path;
        const lower = path.toLowerCase();
        const method = methods.has(req.method) ? req.method : 'OTHER';
        const route = routes.find(r => (r.methods[method.toLowerCase()] || (method === 'HEAD' && r.methods.get)) &&
            (lower === r.prefix || lower.startsWith(r.prefix + '/')) && r.regexp.test(path.slice(r.prefix.length) || '/'));
        const incoming = req.header('x-request-id');
        const context: RequestContext = { requestId: incoming && uuid.test(incoming) ? incoming.toLowerCase() : randomUUID(),
            traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'),
            start: String(BigInt(Date.now()) * 1_000_000n), route: route?.path ?? 'unmatched', method };
        if (route && /^\/api\/v2\/(hotels|flights|golf)\//.test(route.path)) {
            const flow = req.header('x-workflow-id');
            context.workflowId = flow && uuid.test(flow) ? flow.toLowerCase() : randomUUID();
            res.setHeader('X-Workflow-ID', context.workflowId);
        }
        const started = process.hrtime.bigint();
        res.setHeader('X-Request-ID', context.requestId);
        const finish = (status?: number) => {
            res.off('finish', finish);
            res.off('close', finish);
            openingStreams.delete(res);
            completedRequests.publish({ context, status: status ?? (res.writableFinished ? res.statusCode : 499),
                durationMs: Number(process.hrtime.bigint() - started) / 1e6 });
        };
        const ready = () => {
            // A subscribed inbox is already serving the request. Time the handshake once.
            res.once('close', () => requestContext.run(context, () => emitEvent('INFO', 'support.stream.closed', {
                durationMs: Number(process.hrtime.bigint() - started) / 1e6,
            })));
            finish(res.statusCode);
        };
        if (context.route === '/api/v2/admin/support/stream' || context.route === '/api/v2/support/stream') {
            openingStreams.set(res, ready);
        }
        res.once('finish', finish);
        res.once('close', finish);
        requestContext.run(context, next);
    };
}
