import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';

export async function boundedRead<T>(query: Prisma.PrismaPromise<T>) {
    const [, rows] = await prisma.$transaction([prisma.$executeRaw`SET LOCAL statement_timeout = '2500ms'`, query]);
    return rows;
}

export function recentReviews(before?: bigint) {
    return boundedRead(
        prisma.hotel_review_items.findMany({
            where: before === undefined ? undefined : { id: { lt: before } },
            orderBy: { id: 'desc' },
            take: 51,
            select: {
                id: true,
                hotel_id: true,
                score: true,
                review_date: true,
                headline: true,
                pros: true,
                cons: true,
            },
        }),
    );
}

function duffelOperation(endpoint: string, method: string | null) {
    // Older logs can contain full URLs and customer-specific path segments. Return only a category.
    const path = endpoint.split(/[?#]/, 1)[0].toLowerCase();
    if (/\/air\/offer_requests(?:\/|$)/.test(path)) return method === 'POST' ? 'Flight search' : 'Search lookup';
    if (/\/air\/offers(?:\/|$)/.test(path)) return 'Offer lookup';
    if (/\/air\/order_cancellations(?:\/|$)/.test(path)) return 'Cancellation';
    if (/\/air\/orders(?:\/|$)/.test(path)) return method === 'POST' && path.endsWith('/orders') ? 'Create order' : 'Order activity';
    if (/\/payments\/balances(?:\/|$)/.test(path)) return 'Balance check';
    if (/\/places\/suggestions(?:\/|$)/.test(path)) return 'Place search';
    return null;
}

export async function latestSupplierCalls(provider?: string) {
    const rows = await boundedRead(
        prisma.api_logs.findMany({
            where: {
                created_at: { not: null },
                provider: provider
                    ? { in: provider === 'travelgatex' ? ['travelgatex', 'tgx'] : [provider] }
                    : undefined,
            },
            orderBy: { created_at: 'desc' },
            take: 50,
            select: { provider: true, response_status: true, duration_ms: true, created_at: true, endpoint: true, method: true },
        }),
    );
    return rows.map(({ endpoint, method, ...row }) => ({
        ...row, operation: row.provider === 'duffel' ? duffelOperation(endpoint, method) : null,
    }));
}

export function deviceVersions() {
    return boundedRead(
        prisma.device_push_tokens.groupBy({
            by: ['platform', 'app_version'],
            _count: { id: true },
            _max: { updated_at: true },
            orderBy: { _max: { updated_at: 'desc' } },
            take: 50,
        }),
    );
}

export function publicSettings() {
    return boundedRead(
        prisma.admin_settings.findMany({
            where: { key: { in: ['stays_maintenance', 'stays_health_status', 'stays_health_checked_at'] } },
            select: { key: true, value: true },
        }),
    );
}

export function jobHistory() {
    return boundedRead(
        prisma.$queryRaw<
            {
                endpoint: string;
                last_run: Date;
                last_success: Date | null;
                status: number;
                duration_ms: number;
            }[]
        >`SELECT endpoint,last_run,last_success,status,duration_ms FROM monitoring_scheduled_jobs ORDER BY endpoint LIMIT 100`,
    );
}
