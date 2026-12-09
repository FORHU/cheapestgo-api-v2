import postgres from 'postgres';
import { config } from '@/config';

/**
 * A raw `postgres` pool for long jobs that need one connection to themselves.
 *
 * Prisma is this API's database access and stays so. This exists for the one shape Prisma does
 * not answer well: a session-scoped advisory lock held across an hour of work. `pg_advisory_lock`
 * belongs to the *connection*, so the lock and the work must share one, and Prisma hands out
 * whichever pooled connection is free per query. Its interactive transaction would pin one, but
 * wrapping an hour-long portfolio sync in a single transaction is a different and worse problem:
 * one rollback at the end instead of progress, and a transaction holding row locks for an hour.
 *
 * `postgres` was already a dependency — `lib/support/events.ts` uses it for LISTEN/NOTIFY, for
 * the same reason, that a listener owns its connection.
 *
 * Deliberately small. This is not a second database layer for the API to drift into: it is five
 * connections for scheduled work, and anything a request serves should be going through Prisma.
 */
let pool: postgres.Sql | undefined;

export function getSqlAdmin(): postgres.Sql {
    if (!pool) {
        pool = postgres(config.DATABASE_URL, {
            // Shared with everything else this process does. A job of this length must not sit
            // on more of the pool than the one connection it actually needs.
            max: 5,
            idle_timeout: 10,
            connect_timeout: 10,
            onnotice: () => {},
        });
    }
    return pool;
}

/** Closes the pool. For tests and shutdown; nothing in a request path should call this. */
export async function endSqlAdmin(): Promise<void> {
    if (pool) {
        await pool.end({ timeout: 5 });
        pool = undefined;
    }
}
