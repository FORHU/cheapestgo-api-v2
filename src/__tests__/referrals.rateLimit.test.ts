import { describe, it, expect, vi, beforeEach } from 'vitest';

const store = vi.hoisted(() => ({ counts: new Map<string, number>(), down: false }));
vi.mock('@/lib/redis', () => ({
    redis: {
        incr: vi.fn(async (key: string) => {
            if (store.down) throw new Error('Stream isn\'t writeable');
            const n = (store.counts.get(key) ?? 0) + 1;
            store.counts.set(key, n);
            return n;
        }),
        expire: vi.fn(async () => 1),
    },
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { BUDGET, resetTravelpayoutsBudget, takeTravelpayoutsCall, travelpayoutsAnswered } from '@/lib/referrals/rateLimit';

const T0 = Date.parse('2026-12-15T08:00:05Z');

beforeEach(() => { store.counts.clear(); store.down = false; resetTravelpayoutsBudget(); });

describe('the Travelpayouts call budget', () => {
    it('allows BUDGET calls a minute, shared through Redis, and the next minute starts over', async () => {
        for (let i = 0; i < BUDGET; i++) expect(await takeTravelpayoutsCall(T0)).toBe(true);
        expect(await takeTravelpayoutsCall(T0)).toBe(false);
        expect(await takeTravelpayoutsCall(T0 + 60_000)).toBe(true);
    });

    it('counts in this process while Redis is down', async () => {
        store.down = true;
        for (let i = 0; i < BUDGET; i++) expect(await takeTravelpayoutsCall(T0)).toBe(true);
        expect(await takeTravelpayoutsCall(T0)).toBe(false);
    });

    it("pauses until Travelpayouts' reset after a 429 or when it says nothing is left", async () => {
        travelpayoutsAnswered(429, new Headers({ 'x-rate-limit-reset': '20' }), T0);
        expect(await takeTravelpayoutsCall(T0 + 19_000)).toBe(false);
        expect(await takeTravelpayoutsCall(T0 + 21_000)).toBe(true);

        resetTravelpayoutsBudget();
        travelpayoutsAnswered(200, new Headers({ 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': '5' }), T0);
        expect(await takeTravelpayoutsCall(T0 + 1_000)).toBe(false);
    });

    it('carries on when calls are left', async () => {
        travelpayoutsAnswered(200, new Headers({ 'x-rate-limit-remaining': '30' }), T0);
        expect(await takeTravelpayoutsCall(T0)).toBe(true);
    });
});
