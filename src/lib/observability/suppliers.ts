import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';

export type Provider = 'travelgatex' | 'etg' | 'duffel' | 'mystifly' | 'stripe' | 'resend' | 'smtp' | 'mapbox';
export type Operation = 'search' | 'lookup' | 'book' | 'cancel' | 'quote' | 'send' | 'payment' | 'session' | 'canary' | 'download' | 'gateway' | 'other';
type Business = 'unknown' | 'success' | 'failed' | 'zero' | 'partial' | 'timeout' | 'cache_hit';
export interface SupplierEvent {
    provider: Provider; operation: Operation; attemptId: string; phase: 'attempt' | 'result' | 'cache';
    durationMs: number; transport: 'http' | 'network' | 'timeout' | 'smtp' | 'none'; status?: number; business: Business; code?: string;
}
export const supplierEvents = channel('cheapestgo.supplier');
const knownCodes = new Set(['ALL_PROCESSES_FAILED', 'WRONG_FIELD', 'NO_RESULTS', 'ACCESS_ERROR', 'VALIDATION_ERROR',
    'offer_no_longer_available', 'invalid_request', 'rate_limit', 'card_declined', 'payment_intent_unexpected_state',
    'insufficient_balance', 'invalid', 'timeout', '104', '204']);
function codeOf(code: unknown) {
    if (typeof code !== 'string' && typeof code !== 'number') return undefined;
    return knownCodes.has(String(code)) || /^\d{3}$/.test(String(code)) ? String(code) : 'other';
}
export function attempt(provider: Provider, operation: Operation) {
    const attemptId = randomUUID(), start = performance.now();
    return (phase: SupplierEvent['phase'], transport: SupplierEvent['transport'], business: Business, status?: number, code?: unknown) => {
        supplierEvents.publish({ provider, operation, attemptId, phase, transport, business, status,
            durationMs: Math.max(0, performance.now() - start), code: codeOf(code) } satisfies SupplierEvent);
    };
}
const responses = new WeakMap<Response, { provider: Provider; operation: Operation; report: ReturnType<typeof attempt> }>();
export async function supplierFetch(provider: Provider, operation: Operation, url: Parameters<typeof fetch>[0], init?: RequestInit, send = fetch) {
    const report = attempt(provider, operation);
    try {
        const res = await send(url, init);
        report('attempt', 'http', res.ok ? 'unknown' : 'failed', res.status);
        responses.set(res, { provider, operation, report });
        return res;
    } catch (error) {
        const timeout = ['AbortError', 'TimeoutError'].includes(error?.name) || init?.signal?.reason?.name === 'TimeoutError';
        report('attempt', timeout ? 'timeout' : 'network', timeout ? 'timeout' : 'failed');
        throw error;
    }
}

function classify(provider: Provider, op: Operation, body: any): { business: Business; code?: unknown } {
    if (!body || typeof body !== 'object') return { business: 'unknown' };
    const hotel: any = Object.values(body.data?.hotelX ?? {})[0];
    const errors = hotel?.errors ?? body.errors;
    const warnings = Array.isArray(hotel?.warnings) ? hotel.warnings : [];
    const code = errors?.[0]?.code ?? body.error?.code ?? body.ErrorCode ?? (typeof body.error === 'string' ? body.error : undefined);
    const failed = !!(errors?.length || body.error || body.Success === false || body.status === 'error');
    const items = hotel?.options ?? body.data?.hotels ?? body.data?.offers ?? body.features ?? (Array.isArray(body.data) ? body.data : undefined);
    if ((op === 'search' || op === 'canary') && Array.isArray(items) && items.length && (failed || warnings.length)) return { business: 'partial', code };
    if (warnings.some((w: any) => String(w?.type) === '104' || /timeout/i.test(w?.description ?? ''))) return { business: 'timeout', code: '104' };
    if (warnings.some((w: any) => String(w?.type) === '204')) return { business: 'zero', code: '204' };
    if (failed) return { business: 'failed', code };
    if (op === 'search' || op === 'canary') return { business: Array.isArray(items) ? (items.length ? 'success' : 'zero') : 'unknown' };
    const confirmed = provider === 'stripe' ? !!body.object : provider === 'mystifly' ? body.Success === true :
        provider === 'resend' ? !!(body.id || body.data) : !!(body.data || body.features || hotel);
    return { business: confirmed ? 'success' : 'unknown' };
}
export function observePayload(res: Response, body: unknown) {
    const seen = responses.get(res);
    if (!seen) return;
    responses.delete(res);
    try {
        const { business, code } = classify(seen.provider, seen.operation, body);
        seen.report('result', 'http', res.ok ? business : 'failed', res.status, code);
    } catch { seen.report('result', 'http', 'unknown', res.status); }
}
export async function supplierJson(res: Response): Promise<any> {
    try {
        const body = await res.json();
        observePayload(res, body);
        return body;
    } catch (error) {
        responses.get(res)?.report('result', 'http', 'failed', res.status);
        throw error;
    }
}

const providers: Provider[] = ['travelgatex','etg','duffel','mystifly','stripe','resend','smtp','mapbox'];
const history = new Map<Provider, { success?: number; failure?: number }>();
supplierEvents.subscribe(value => {
    const event = value as SupplierEvent;
    const record = history.get(event.provider) ?? {};
    if (event.business === 'success') record.success = Date.now() / 1000;
    if (event.business === 'failed' || event.business === 'timeout') record.failure = Date.now() / 1000;
    history.set(event.provider, record);
});
export function supplierEvidence() {
    return providers.map(provider => ({ provider, ...history.get(provider) }));
}
