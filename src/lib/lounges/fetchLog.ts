import { randomUUID } from 'node:crypto';
import { redis } from '@/lib/redis';
import type { DroppedOffer, Lounge, LoungeMode, LoungePartner } from '@/lib/lounges/types';

/**
 * The back office's log of lounge fetches (GET /admin/lounges/log): one entry per call to the
 * provider for one airport, answered or failed, with every offer kept or dropped and why.
 *
 * Kept 15 minutes and no longer: LoungePair's terms allow an answer to be kept that long and forbid
 * storing their data, and the user chose to keep the whole log inside that (2026-12-22). One Redis
 * sorted set, each fetch a JSON member scored by its time; every write trims by age and by count and
 * sets the key to expire, so nothing outlives 15 minutes and an idle log disappears. A Redis that is
 * down loses entries silently: a search never waits on, or fails because of, its log.
 */
export const LOG_KEY = 'lounges:log:v1';
export const KEEP_MS = 15 * 60_000;
/** Enough for every airport we list (151) asked more than three times over. */
export const KEEP_MAX = 500;
const ERROR_MAX = 300;

export interface LoungeFetch {
    /** Random, for the page's rows. */
    id: string;
    /** When the fetch started, ISO. */
    at: string;
    airport: string;
    /** From our airport list. */
    city: string | null;
    partner: LoungePartner;
    mode: LoungeMode;
    outcome: 'answered' | 'failed';
    ms: number;
    /** Why it failed; null when it answered. */
    error: string | null;
    /** What was kept, cheapest first. */
    lounges: Array<Pick<Lounge, 'id' | 'name' | 'kind' | 'terminal' | 'price'>>;
    dropped: DroppedOffer[];
}

export async function recordFetch(fetch: Omit<LoungeFetch, 'id'>): Promise<void> {
    const entry: LoungeFetch = { id: randomUUID(), ...fetch, error: fetch.error === null ? null : fetch.error.slice(0, ERROR_MAX) };
    try {
        await redis.multi()
            .zadd(LOG_KEY, Date.parse(entry.at), JSON.stringify(entry))
            .zremrangebyscore(LOG_KEY, '-inf', Date.now() - KEEP_MS)
            .zremrangebyrank(LOG_KEY, 0, -(KEEP_MAX + 1))
            .pexpire(LOG_KEY, KEEP_MS)
            .exec();
    } catch {
        // No entry this time; the server log still has the fetch.
    }
}

/** The last 15 minutes of fetches, newest first; null when Redis cannot be read. */
export async function recentFetches(): Promise<LoungeFetch[] | null> {
    let members: string[];
    try {
        // Cut again here: an entry is never shown past its 15 minutes, even before a write trims it.
        members = await redis.zrevrangebyscore(LOG_KEY, '+inf', `(${Date.now() - KEEP_MS}`);
    } catch {
        return null;
    }
    return members.flatMap(member => {
        try {
            return [JSON.parse(member) as LoungeFetch];
        } catch {
            return [];
        }
    });
}
