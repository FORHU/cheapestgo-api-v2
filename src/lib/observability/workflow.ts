import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { requestContext, type RequestContext } from './request';

type Stage = 'booking' | 'webhook' | 'payment' | 'confirmation';
type Outcome = 'started' | 'received' | 'authorized' | 'succeeded' | 'failed' | 'pending';
interface Entry { context: RequestContext; stage: Stage; outcome: Outcome; paymentKey?: string; bind: boolean }
export type WorkflowOutput = (entry: Entry) => void;
let enqueue: ((entry: Entry) => void) | undefined;

// Only an irreversible digest crosses the telemetry boundary. The payment intent and
// its idempotency parameters are never changed to carry monitoring state.
export function workflowStep(stage: Stage, outcome: Outcome, paymentId?: string, bind = false) {
    const context = requestContext.getStore();
    if (!context || !enqueue) return;
    if (paymentId) context.paymentKey = createHash('sha256').update(paymentId).digest('hex');
    enqueue({ context, stage, outcome, paymentKey: context.paymentKey, bind });
}

export function workflowQueue(resolve: (entry: Entry) => Promise<string | undefined>, output: WorkflowOutput, dropped: () => void) {
    let tail = Promise.resolve(), pending = 0;
    function push(entry: Entry) {
        if (pending >= 256) { dropped(); return; }
        pending++;
        tail = tail.then(async () => {
            try {
                const canonical = await resolve(entry);
                if (canonical) entry.context.workflowId = canonical;
            } catch { dropped(); }
            output(entry);
        }).catch(dropped).finally(() => { pending--; });
    }
    return { push, drain: () => tail };
}

export function startWorkflows(output: WorkflowOutput, dropped: () => void, databaseUrl = process.env.DATABASE_URL!) {
    const url = new URL(databaseUrl);
    for (const key of ['schema', 'pool_timeout', 'connection_limit', 'pgbouncer']) url.searchParams.delete(key);
    const sql = postgres(url.toString(), { max: 1, idle_timeout: 10, connect_timeout: 2,
        connection: { statement_timeout: 2000 }, onnotice: () => {} });
    let cleanupAt = 0;
    const queue = workflowQueue(async ({ context, paymentKey, bind }) => {
        if (!paymentKey) return;
        if (bind && context.workflowId) {
            await sql`INSERT INTO monitoring_payment_workflows (payment_key, workflow_id) VALUES (${paymentKey}, ${context.workflowId})
                ON CONFLICT (payment_key) DO NOTHING`;
            if (Date.now() >= cleanupAt) {
                cleanupAt = Date.now() + 3600_000;
                await sql`DELETE FROM monitoring_payment_workflows WHERE payment_key IN (SELECT payment_key FROM monitoring_payment_workflows
                    WHERE created_at < now() - interval '90 days' ORDER BY created_at LIMIT 1000)`;
            }
        }
        const [found] = await sql`SELECT workflow_id FROM monitoring_payment_workflows WHERE payment_key = ${paymentKey}`;
        return found?.workflow_id;
    }, output, dropped);
    enqueue = queue.push;
    return { sql, drain: queue.drain, close: async () => {
        if (enqueue === queue.push) enqueue = undefined;
        await queue.drain();
        await sql.end({ timeout: 2 });
    } };
}
