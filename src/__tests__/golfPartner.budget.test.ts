import { describe, it, expect, vi, beforeEach } from 'vitest';

const redis = vi.hoisted(() => ({ incr: vi.fn(), expire: vi.fn() }));
vi.mock('@/lib/redis', () => ({ redis }));

import { CALLS_PER_MINUTE, takeCall } from '@/lib/golf/partner/budget';

/** Every api-v2 process shares one count a minute, kept under Deemples' limit (spec §6.9). */

const AT = new Date('2026-12-23T10:00:30Z');
const KEY = `golf:partner:deemples:budget:${Math.floor(AT.getTime() / 60_000)}`;

beforeEach(() => {
    redis.incr.mockReset();
    redis.expire.mockReset().mockResolvedValue(1);
});

describe('takeCall', () => {
    it("counts the call in this minute's shared count, which goes after two minutes", async () => {
        redis.incr.mockResolvedValueOnce(1);
        expect(await takeCall(AT)).toBe(true);
        expect(redis.incr).toHaveBeenCalledWith(KEY);
        expect(redis.expire).toHaveBeenCalledWith(KEY, 120);
    });

    it(`allows ${CALLS_PER_MINUTE} calls a minute between every process, and no more`, async () => {
        redis.incr.mockResolvedValueOnce(CALLS_PER_MINUTE).mockResolvedValueOnce(CALLS_PER_MINUTE + 1);
        expect(await takeCall(AT)).toBe(true);
        expect(await takeCall(AT)).toBe(false);
        expect(redis.expire).not.toHaveBeenCalled();
    });

    it('lets the call go ahead when Redis cannot be reached', async () => {
        redis.incr.mockRejectedValueOnce(new Error('Connection is closed.'));
        expect(await takeCall(AT)).toBe(true);
    });
});
