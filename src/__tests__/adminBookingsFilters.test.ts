import { describe, expect, it, vi } from 'vitest';
// A static import is safe because vi.mock is hoisted above it; top-level await is not allowed here.
import { listAdminBookings } from '@/repositories/adminBookings.repository';

/**
 * The product and brand filters, checked without a database.
 *
 * `staffBookings.postgres.test.ts` proves the filtered query answers correctly, but it only
 * runs where a PostgreSQL service exists. What is worth catching before then is the shape:
 * the search and the product narrow the same row set, so they have to be combined. Written as
 * two clauses chosen between — which is how the search clause was written before the product
 * one joined it — searching inside flights would quietly answer with every flight there is.
 */
const calls: { sql: string; values: unknown[] }[] = [];
vi.mock('@/lib/prisma', () => ({
    prisma: {
        $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
            // The repository composes with a tagged template, so the stub has to compose too
            // before there is any SQL to assert on.
            const { Prisma } = require('@prisma/client') as typeof import('@prisma/client');
            const composed = Prisma.sql(strings, ...values);
            calls.push({ sql: composed.sql, values: composed.values });
            return Promise.resolve([{ total: 0, rows: [] }]);
        },
    },
}));

const query = async (...args: Parameters<typeof listAdminBookings>) => {
    calls.length = 0;
    await listAdminBookings(...args);
    return calls[0];
};

describe('the staff bookings index', () => {
    it('narrows by search and product together, not one instead of the other', async () => {
        const { sql, values } = await query(1, 'manila', 'All', 'flight');
        expect(sql).toMatch(/a ILIKE \?\)\) AND r\.type = \?/);
        expect(values).toContain('%manila%');
        expect(values).toContain('flight');
    });

    it('asks for everything when neither filter is given', async () => {
        const { sql } = await query(1, '', 'All', 'all');
        expect(sql).not.toMatch(/WHERE r\.type/);
        expect(sql).not.toMatch(/ILIKE/);
        expect(sql).not.toMatch(/staff_booking_brands owned/);
    });

    it('filters a product on its own without a search', async () => {
        const { sql, values } = await query(1, '', 'All', 'hotel');
        expect(sql).toMatch(/WHERE r\.type = \?\)/);
        expect(sql).not.toMatch(/ILIKE/);
        expect(values).toContain('hotel');
    });

    it('joins brand attribution only when a brand is chosen', async () => {
        const airanggo = await query(1, '', 'AirangGo', 'all');
        expect(airanggo.sql).toMatch(/JOIN staff_booking_brands owned .*owned\.brand=\?/);
        expect(airanggo.values).toContain('AirangGo');

        const everyBrand = await query(1, '', 'All', 'all');
        expect(everyBrand.values).not.toContain('All');
    });
});

describe('the needs-attention view', () => {
    it('narrows to rows with a reason, together with the other filters', async () => {
        const { sql, values } = await query(1, 'manila', 'All', 'flight', 'attention');
        expect(sql).toMatch(/a ILIKE \?\)\) AND r\.type = \? AND r\.attention IS NOT NULL/);
        expect(values).toContain('flight');
    });

    it('leaves the full list alone when no view is asked for', async () => {
        const { sql } = await query(1, '', 'All', 'all');
        expect(sql).not.toMatch(/r\.attention IS NOT NULL/);
        // The reason is still computed, so a row in the full list can say why it is stuck.
        expect(sql).toMatch(/AS attention/);
    });

    it('only flags a missing ticket for a flight still to depart', async () => {
        const { sql } = await query(1, '', 'All', 'all');
        expect(sql).toMatch(/No ticket two hours after booking/);
        expect(sql).toMatch(/s\.departure > now\(\)/);
    });
});
