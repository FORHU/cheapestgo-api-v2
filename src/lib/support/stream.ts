import { Response } from 'express';
import { subscribe, onStaffSessionEnd, type SupportEvent } from '@/lib/support/events';
import { sessionIsActive } from '@/lib/auth/staffSessions';
import { isRevoked } from '@/lib/auth/sessionRevocation';
import { recordSupportStreamOpening } from '@/lib/observability/request';
import { emitEvent } from '@/lib/observability/events';

/**
 * One Server-Sent Events stream, held open until the client goes away.
 *
 * Deliberately plain: an event carries ids, not content. Whoever receives one fetches the
 * conversation it names, so a reader that connects late sees current rows instead of replaying
 * whatever happened to be in a buffer, and a long message never has to fit down the wire twice.
 *
 * A heartbeat every 25 seconds, because the thing between the browser and this process is
 * usually a proxy with an idle timeout, and a silent stream looks identical to a dead one. The
 * comment form is used so a client that only listens for named events ignores it.
 */
const HEARTBEAT_MS = 25_000;

export interface StreamOptions {
    /** A conversation to follow, or null to follow every one — which is what the inbox wants. */
    conversationId: string | null;
    /** Decides whether an event is this reader's business. */
    relay?: (event: SupportEvent) => boolean;
}

export async function openEventStream(res: Response, opts: StreamOptions): Promise<void> {
    res.writeHead(200, {
        'Content-Type':  'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection':    'keep-alive',
        // Nginx buffers a response body by default, which for a stream means holding every
        // event until the connection ends — the one shape this must not take.
        'X-Accel-Buffering': 'no',
    });

    const send = (event: string, data: unknown) => {
        if (res.writableEnded) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const relay = opts.relay ?? (() => true);
    let unsubscribe: (() => void) | null = null;
    const session = res.req?.user;
    let stopWatchingSession: (() => void) | undefined;
    let closed = false;
    const close = () => {
        closed = true;
        clearInterval(heartbeat);
        stopWatchingSession?.();
        unsubscribe?.();
        unsubscribe = null;
        if (!res.writableEnded) res.end();
    };
    res.once('close', close);
    res.once('error', close);

    // A browser may hold this response open across revocation. Check each staff
    // notification before delivery, and disconnect idle streams at the heartbeat.
    let pending = Promise.resolve();
    const whileActive = (write: () => void) => {
        if (closed) return;
        if (!session?.sid) { write(); return; }
        pending = pending.then(async () => {
            if (closed) return;
            if (!session.exp || session.exp * 1000 <= Date.now() ||
                !await sessionIsActive(session) || await isRevoked(session)) return close();
            if (!closed) write();
        }).catch(close);
    };

    const heartbeat = setInterval(() => {
        whileActive(() => { if (!res.writableEnded) res.write(': keep-alive\n\n'); });
    }, HEARTBEAT_MS);
    try {
        if (session?.sid) {
            stopWatchingSession = await onStaffSessionEnd(session.sid, close);
            if (closed) { stopWatchingSession(); return; }
        }
        unsubscribe = await subscribe(opts.conversationId, (event) => {
            if (!relay(event)) return;
            whileActive(() => send('support', event));
        });
        if (closed) { unsubscribe(); return; }
        // Announced only now, because a client is entitled to read it as "I am listening" and
        // act — and anything it triggers before the subscription exists is delivered to nobody.
        // Sending it first made the whole stream look broken under a client that replied
        // immediately, while passing whenever anything at all happened in between.
        whileActive(() => {
            send('open', { at: new Date().toISOString() });
            recordSupportStreamOpening(res);
        });
    } catch {
        // The bus is unreachable. Close rather than hold a stream that will never say anything:
        // the client reconnects and refetches, which is visibly slow instead of silently stale.
        emitEvent('WARN', 'support.stream.unavailable');
        send('error', { message: 'stream unavailable' });
        close();
        return;
    }

}
