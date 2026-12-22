import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** A stand-in for ioredis: records what one MULTI would do, and answers reads with `members`. */
const fake = vi.hoisted(() => {
    const state = { ops: [] as unknown[][], members: [] as string[], fail: false };
    const chain = {
        zadd: (...a: unknown[]) => { state.ops.push(['zadd', ...a]); return chain; },
        zremrangebyscore: (...a: unknown[]) => { state.ops.push(['zremrangebyscore', ...a]); return chain; },
        zremrangebyrank: (...a: unknown[]) => { state.ops.push(['zremrangebyrank', ...a]); return chain; },
        pexpire: (...a: unknown[]) => { state.ops.push(['pexpire', ...a]); return chain; },
        exec: async () => { if (state.fail) throw new Error("Stream isn't writeable"); return []; },
    };
    const redis = {
        multi: () => chain,
        zrevrangebyscore: vi.fn(async (..._args: unknown[]) => { if (state.fail) throw new Error('down'); return state.members; }),
    };
    return { state, redis };
});
vi.mock('@/lib/redis', () => ({ redis: fake.redis }));

import { KEEP_MAX, KEEP_MS, LOG_KEY, recentFetches, recordFetch, type LoungeFetch } from '@/lib/lounges/fetchLog';

/**
 * The back office's lounge log: 15 minutes and no more, as LoungePair's terms allow, and never in
 * the way of a search when Redis is down.
 */

const NOW = Date.parse('2026-12-22T06:00:00.000Z');

const fetched = (over: Partial<Omit<LoungeFetch, 'id'>> = {}): Omit<LoungeFetch, 'id'> => ({
    at: new Date(NOW - 1_000).toISOString(),
    airport: 'MNL',
    city: 'Manila',
    partner: 'loungepair',
    mode: 'live',
    outcome: 'answered',
    ms: 180,
    error: null,
    lounges: [{ id: 'garden', name: 'Garden Lounge', kind: 'lounge', terminal: 'Terminal 3', price: { amount: 30, currency: 'USD' } }],
    dropped: [],
    ...over,
});

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    fake.state.ops = [];
    fake.state.members = [];
    fake.state.fail = false;
    fake.redis.zrevrangebyscore.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('recordFetch', () => {
    it('adds the fetch at its time, with an id, drops what is past 15 minutes or past the newest 500, and expires the rest', async () => {
        await recordFetch(fetched());
        const [add, byAge, byCount, expiry] = fake.state.ops;
        expect(add.slice(0, 3)).toEqual(['zadd', LOG_KEY, NOW - 1_000]);
        expect(JSON.parse(add[3] as string)).toEqual({ id: expect.any(String), ...fetched() });
        expect(byAge).toEqual(['zremrangebyscore', LOG_KEY, '-inf', NOW - KEEP_MS]);
        expect(byCount).toEqual(['zremrangebyrank', LOG_KEY, 0, -(KEEP_MAX + 1)]);
        expect(expiry).toEqual(['pexpire', LOG_KEY, KEEP_MS]);
    });

    it('keeps 15 minutes and 500 fetches, as LoungePair allows an answer to be kept', () => {
        expect(KEEP_MS).toBe(15 * 60_000);
        expect(KEEP_MAX).toBe(500);
    });

    it('cuts a long error to 300 characters', async () => {
        await recordFetch(fetched({ outcome: 'failed', error: 'x'.repeat(1_000), lounges: [] }));
        expect(JSON.parse(fake.state.ops[0][3] as string).error).toHaveLength(300);
    });

    it('says nothing when Redis is down: the search does not wait on its log', async () => {
        fake.state.fail = true;
        await expect(recordFetch(fetched())).resolves.toBeUndefined();
    });
});

describe('recentFetches', () => {
    it('reads the last 15 minutes, newest first, and skips what it cannot read', async () => {
        const newer = { id: 'b', ...fetched({ airport: 'ICN' }) };
        const older = { id: 'a', ...fetched() };
        fake.state.members = [JSON.stringify(newer), 'not json', JSON.stringify(older)];
        expect(await recentFetches()).toEqual([newer, older]);
        expect(fake.redis.zrevrangebyscore).toHaveBeenCalledWith(LOG_KEY, '+inf', `(${NOW - KEEP_MS}`);
    });

    it('is null when Redis cannot be read, so the page can say the log is not there', async () => {
        fake.state.fail = true;
        expect(await recentFetches()).toBeNull();
    });
});
