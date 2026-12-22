import { prisma } from '@/lib/prisma';

// Keep one DB operation in flight even if its caller has already reached its deadline.
// Concurrent probes share the same bounded response. A wedged pool therefore cannot
// accumulate waiting queries or make a burst of load-balancer checks fan out to Postgres.
export function createReadinessProbe(query: () => Promise<unknown>, ttl = 5000, deadline = 1500): () => Promise<boolean> {
    let pending: Promise<boolean> | undefined;
    let expires = 0;
    let ready = false;
    return () => {
        if (pending) return pending;
        if (Date.now() < expires) return Promise.resolve(ready);
        let timer: NodeJS.Timeout;
        const operation = Promise.resolve().then(query).then(() => true, () => false);
        const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), deadline); });
        pending = Promise.race([operation, timeout]).then(result => {
            ready = result;
            expires = Date.now() + ttl;
            clearTimeout(timer);
            return result;
        });
        const settled = pending;
        void Promise.all([operation, settled]).then(() => { pending = undefined; });
        return settled;
    };
}

export const databaseReady = createReadinessProbe(() => prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '750ms'`;
    await tx.$queryRaw`SELECT 1`;
}, { maxWait: 500, timeout: 1000 }));
