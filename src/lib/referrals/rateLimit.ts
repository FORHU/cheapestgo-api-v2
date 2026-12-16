import { redis } from '@/lib/redis';
import { logger } from '@/lib/logger';

/**
 * Travelpayouts' limit on our token: 60 calls a minute (its `x-rate-limit` header), for every
 * process that holds it. We stay under it two ways:
 *
 *   - a budget of BUDGET calls per clock minute, counted in Redis so all API processes share it
 *     (in this process alone while Redis is down);
 *   - a pause until Travelpayouts' own reset whenever it says the minute is spent: a 429, or
 *     `x-rate-limit-remaining: 0`.
 *
 * A call over the budget is not made: that search gets no referral offers and its section stays
 * hidden, which costs less than a 429 that would hide everyone's.
 */
export const BUDGET = 50;

let blockedUntil = 0;
const local = { minute: -1, calls: 0 };

const minuteNow = (now: number) => Math.floor(now / 60_000);

/** Counts one call and says whether it may be made. */
export async function takeTravelpayoutsCall(now: number = Date.now()): Promise<boolean> {
    if (now < blockedUntil) return false;
    const minute = minuteNow(now);
    let calls: number;
    try {
        const key = `tp:calls:v1:${minute}`;
        calls = await redis.incr(key);
        if (calls === 1) void redis.expire(key, 120).catch(() => {});
    } catch {
        if (local.minute !== minute) { local.minute = minute; local.calls = 0; }
        calls = ++local.calls;
    }
    if (calls > BUDGET) {
        logger.warn('[referrals] travelpayouts budget spent for this minute', { calls, budget: BUDGET });
        return false;
    }
    return true;
}

/** Reads Travelpayouts' answer for its own count of what is left. */
export function travelpayoutsAnswered(status: number, headers: Headers, now: number = Date.now()): void {
    const remaining = Number(headers.get('x-rate-limit-remaining'));
    if (status !== 429 && !(headers.has('x-rate-limit-remaining') && remaining <= 0)) return;
    const reset = Number(headers.get('x-rate-limit-reset'));
    const waitMs = (Number.isFinite(reset) && reset > 0 ? reset : 60) * 1000;
    blockedUntil = Math.max(blockedUntil, now + waitMs);
    logger.warn('[referrals] travelpayouts rate limit reached; pausing', { status, waitMs });
}

/** For tests: forget any pause and this process's count. */
export function resetTravelpayoutsBudget(): void {
    blockedUntil = 0;
    local.minute = -1;
    local.calls = 0;
}
