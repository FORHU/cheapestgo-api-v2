import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { captureException, startErrorGroups } from '@/lib/observability/error-groups';
import { requestContext } from '@/lib/observability/request';

it.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('atomically groups repeated exceptions and exports only allowlisted fields', async () => {
    const sql = postgres(process.env.STAFF_AUTH_TEST_DATABASE_URL!, { max: 1 });
    const output = vi.fn(), drop = vi.fn();
    const worker = startErrorGroups(sql, output, drop);
    const requestId = randomUUID();
    const raise = (marker: string) => requestContext.run({ requestId, traceId: '', spanId: '', start: '0', method: 'POST', route: '/fixture/:id' }, () => {
        captureException(new TypeError(marker));
    });
    try {
        raise('PRIVATE_ONE'); raise('PRIVATE_TWO');
        await worker.flush();
        raise('PRIVATE_THREE');
        await worker.flush();
        expect(drop).not.toHaveBeenCalled();
        const [[group, first], [again, last]] = output.mock.calls;
        expect(again.fingerprint).toBe(group.fingerprint);
        expect(Number(last) - Number(first)).toBe(1);
        expect(group.count).toBe(2);
        expect(JSON.stringify(output.mock.calls)).not.toContain('PRIVATE');
        const rows = await sql`SELECT occurrences FROM monitoring_error_groups WHERE fingerprint=${group.fingerprint}`;
        expect(rows).toEqual([{ occurrences: last }]);
    } finally { worker.close(); await sql.end(); }
});
