import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { requestContext, type RequestContext } from '@/lib/observability/request';
import { startWorkflows, workflowStep } from '@/lib/observability/workflow';

it.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('recovers the original workflow after restart and a retry with a new client ID', async () => {
    const url = process.env.STAFF_AUTH_TEST_DATABASE_URL!;
    const flow = randomUUID(), payment = 'PRIVATE_' + randomUUID();
    const records: object[] = [];
    const output: Parameters<typeof startWorkflows>[0] = e => records.push({ ...e, context: { ...e.context } });
    const dropped = vi.fn();
    const context = (workflowId?: string): RequestContext => ({ requestId: randomUUID(), traceId: 'fixture', spanId: 'fixture', start: '0', method: 'POST', route: '/fixture', workflowId });
    const first = startWorkflows(output, dropped, url);
    try {
        requestContext.run(context(flow), () => workflowStep('booking', 'started', payment, true));
        requestContext.run(context(randomUUID()), () => workflowStep('booking', 'started', payment, true));
    } finally { await first.close(); }
    const restarted = startWorkflows(output, dropped, url);
    try {
        requestContext.run(context(), () => {
            workflowStep('webhook', 'received', payment);
            workflowStep('payment', 'succeeded', payment);
            workflowStep('confirmation', 'failed', payment);
        });
    } finally { await restarted.close(); }
    expect(dropped).not.toHaveBeenCalled();
    expect(records).toHaveLength(5);
    for (const entry of records) expect(entry).toMatchObject({ context: { workflowId: flow } });
    expect(records.slice(-2)).toMatchObject([{ stage: 'payment', outcome: 'succeeded' }, { stage: 'confirmation', outcome: 'failed' }]);
    expect(JSON.stringify(records)).not.toContain(payment);
});
