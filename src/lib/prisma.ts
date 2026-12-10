import { PrismaClient } from '@prisma/client';
import { captureOperationalFailure } from '@/lib/observability/error-groups';

function createClient() {
    const client = new PrismaClient({
        log: [ ...(process.env.NODE_ENV === 'development' ? ['query', 'warn'] as const : []), 'error', { emit: 'event', level: 'error' } ],
    });
    client.$on('error', () => captureOperationalFailure('database', 'prisma', 'query_failed'));
    return client;
}
const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };
export const prisma = globalForPrisma.prisma ?? createClient();
if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;
