import { redis } from '@/lib/redis';

/**
 * Deemples allows our keys 60 calls a minute (spec §4). Every api-v2 process counts its calls in one
 * Redis key a minute, and stops at CALLS_PER_MINUTE, which leaves room under that limit. A Redis
 * that cannot be reached does not stop a call: Deemples' own 429 still pauses us (deemples.ts).
 */
export const CALLS_PER_MINUTE = 45;

/** Whether one more call fits in this minute, counting it if it does. */
export async function takeCall(now: Date = new Date()): Promise<boolean> {
    const key = `golf:partner:deemples:budget:${Math.floor(now.getTime() / 60_000)}`;
    try {
        const used = await redis.incr(key);
        if (used === 1) await redis.expire(key, 120);
        return used <= CALLS_PER_MINUTE;
    } catch {
        return true;
    }
}
