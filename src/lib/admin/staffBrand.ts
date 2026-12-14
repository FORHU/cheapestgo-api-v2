import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { BOOKING_REFERENCE_PATTERN } from '@/lib/payments/bookingReference';

export const staffBrand = z.enum(['All', 'CheapestGo', 'AirangGo']);
export type StaffBrand = z.infer<typeof staffBrand>;
export const readBrand = (input: unknown) => staffBrand.default('All').parse(input);

export function attributedBrand(raw?: string | null, ref?: string | null): StaffBrand | null {
    switch (raw?.trim().toLowerCase()) {
        case 'airanggo': case 'geomeego': return 'AirangGo';
        case 'cheapestgo': return 'CheapestGo';
        case '': case undefined: return ref && BOOKING_REFERENCE_PATTERN.test(ref) ? (ref.startsWith('GG') ? 'AirangGo' : 'CheapestGo') : null;
        default: return null;
    }
}

// A missing brand may be recovered only from a full reference minted by our booking system.
export function recordBrand(raw: Prisma.Sql, ref = Prisma.sql`NULL::text`) {
    return Prisma.sql`staff_record_brand(${raw}, ${ref})`;
}

export function paymentMatchesBrand(brand: StaffBrand, intent: Prisma.Sql) {
    return Prisma.sql`EXISTS (SELECT 1 FROM staff_booking_brands owned
        WHERE owned.payment_intent_id = ${intent} AND owned.brand <> 'Unattributed'
        GROUP BY owned.payment_intent_id HAVING bool_and(owned.brand = ${brand}))`;
}

export function attributedPaymentIds(brand: StaffBrand, ids: string[]) {
    return Prisma.sql`SELECT payment_intent_id FROM staff_booking_brands WHERE payment_intent_id IN (${Prisma.join(ids)})
        AND brand <> 'Unattributed' GROUP BY payment_intent_id HAVING bool_and(brand=${brand})`;
}
