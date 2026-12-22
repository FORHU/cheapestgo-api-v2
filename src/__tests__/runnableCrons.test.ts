import { describe, expect, it } from 'vitest';
import { RUNNABLE_CRONS } from '@/lib/admin/runnableCrons';

describe('jobs an administrator may run now', () => {
    it('leaves out the jobs that cost money per call', () => {
        for (const costly of ['etg-dump-sync', 'sync-hotel-deals', 'duffel-balance-check', 'flight-booking-sweep', 'hotel-booking-sweep']) {
            expect(RUNNABLE_CRONS.has(costly)).toBe(false);
        }
    });

    it('includes the read-only reporters staff run after a suspected discrepancy', () => {
        expect(RUNNABLE_CRONS.has('hotel-reconciliation')).toBe(true);
        expect(RUNNABLE_CRONS.has('poll-pending-tickets')).toBe(true);
    });
});
