import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Every way the OTV credit check can fail to produce a real number must raise a notification.
 *
 * The check is the only warning before OTV starts auto-cancelling refundable bookings at their
 * free-cancellation deadline. It has three non-answering states, and two of them were silent:
 *
 *   - the limit cannot be converted  — always notified
 *   - `OTV_CREDIT_LIMIT` is not set  — notified as of 2026-12-10. v1 set the variable and no v2
 *     production container did, so from the cutover the job skipped every night and recorded it
 *     only in a `reason` field nobody reads
 *   - nothing to sum                 — notified as of 2026-12-10. The sum reads `bookings`, the
 *     sale ledger, and on production every `hotel_bookings` row has no sale row to join to
 *     (15 of 15), so a 0% utilisation is indistinguishable from an unwritten ledger
 *
 * Read as text, for the reason `crontabRoutes.test.ts` gives: `cron.route.ts` pulls in most of
 * the service layer, and a test needing thirty mocks to answer "does this branch warn anyone"
 * is a test that gets deleted. The question is narrow and the file is the honest source for it.
 *
 * Each branch is bounded by the next structural marker, not by a character count. A fixed
 * window reached past the branch into the deadline monitor's own `createNotification`, so the
 * first version of this test passed with the fix reverted.
 */

const SRC = readFileSync(resolve(__dirname, '../..', 'src/routes/cron.route.ts'), 'utf8');

/** The text of one branch: from its opening marker to the marker that starts the next thing. */
function branch(from: string, to: string): string {
    const a = SRC.indexOf(from);
    expect(a, `branch marker not found: ${from}`).toBeGreaterThan(-1);
    const b = SRC.indexOf(to, a + from.length);
    expect(b, `branch end marker not found after ${from}: ${to}`).toBeGreaterThan(a);
    return SRC.slice(a, b);
}

describe('OTV credit check — no silent non-answer', () => {
    it('notifies when OTV_CREDIT_LIMIT is not set', () => {
        expect(branch(`reason: 'OTV_CREDIT_LIMIT not set'`, 'Refundable deadline monitor'))
            .toContain('createNotification');
    });

    it('notifies when there is nothing to sum, rather than reporting a healthy 0%', () => {
        expect(branch('bookingCount === 0', 'if (utilization >=')).toContain('createNotification');
    });

    it('notifies when the limit cannot be converted', () => {
        expect(branch('reason: limitError', '} else {')).toContain('createNotification');
    });

    it('still sums supplier_cost, not the price the guest paid', () => {
        // total_price is the guest's payment including markup, in the guest's own currency.
        // Summing it mixed several currencies and compared the total against a limit in a third.
        const q = branch('SELECT SUM(COALESCE(', 'const outstanding');
        expect(q).toContain('supplier_cost');
        expect(q).not.toContain('total_price');
    });
});
