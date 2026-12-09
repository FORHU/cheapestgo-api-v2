import { createHash } from 'node:crypto';
import { redis } from '@/lib/redis';

/**
 * A missing key, a value that is not JSON and a Redis that is down all read as a miss. The
 * recommender then does the work again: slower, never wrong, and never an error to the caller.
 * The same rule as the hotel search cache in lib/hotels/search.ts.
 */
export async function cacheGetJson<T>(key: string): Promise<T | null> {
    try {
        const raw = await redis.get(key);
        return raw ? (JSON.parse(raw) as T) : null;
    } catch {
        return null;
    }
}

export async function cacheSetJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    try {
        await redis.setex(key, ttlSeconds, JSON.stringify(value));
    } catch {
        // No cache this time; the answer still goes out.
    }
}

export function sha256(input: string): string {
    return createHash('sha256').update(input).digest('hex');
}
