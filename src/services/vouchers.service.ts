import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { logAdminAction } from '@/lib/admin/audit';
import { AppError } from '@/middleware/error.middleware';

export interface StaffActor { id?: string; email?: string; role?: string }

/**
 * Promo codes, as staff manage them.
 *
 * Validated here rather than trusted from the body: a percent above 100, an empty code or a
 * date that does not parse used to reach the table as written. A code that has been redeemed
 * cannot be deleted — its usage rows record what travellers were charged — so it is switched
 * off instead.
 */
const money = z.number().positive().max(1_000_000);
export const voucherInput = z.object({
    code:             z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,32}$/, 'Use 3 to 32 letters, digits, - or _'),
    description:      z.string().trim().max(300).default(''),
    discountType:     z.enum(['percent', 'fixed']),
    discountValue:    money,
    minBookingAmount: money.nullable().optional(),
    maxDiscountAmount: money.nullable().optional(),
    usageLimit:       z.number().int().positive().max(1_000_000).nullable().optional(),
    validFrom:        z.coerce.date().optional(),
    validUntil:       z.coerce.date(),
    category:         z.string().trim().max(40).default('general'),
}).strict().superRefine((v, ctx) => {
    if (v.discountType === 'percent' && v.discountValue > 100) {
        ctx.addIssue({ code: 'custom', path: ['discountValue'], message: 'A percentage cannot be above 100.' });
    }
    if (v.validFrom && v.validUntil <= v.validFrom) {
        ctx.addIssue({ code: 'custom', path: ['validUntil'], message: 'The end must be after the start.' });
    }
});
export type VoucherInput = z.infer<typeof voucherInput>;

export const voucherUpdate = z.object({
    description:       z.string().trim().max(300).optional(),
    usageLimit:        z.number().int().positive().max(1_000_000).nullable().optional(),
    validUntil:        z.coerce.date().optional(),
    minBookingAmount:  money.nullable().optional(),
    maxDiscountAmount: money.nullable().optional(),
    active:            z.boolean().optional(),
}).strict();

export async function createVoucher(input: VoucherInput, actor: StaffActor) {
    const exists = await prisma.vouchers.findUnique({ where: { code: input.code }, select: { id: true } });
    if (exists) throw new AppError(409, `The code ${input.code} already exists.`, 'DUPLICATE_CODE');
    const row = await prisma.vouchers.create({
        data: {
            code: input.code, description: input.description, discount_type: input.discountType,
            discount_value: input.discountValue, min_booking_amount: input.minBookingAmount ?? null,
            max_discount_amount: input.maxDiscountAmount ?? null, usage_limit: input.usageLimit ?? null,
            valid_from: input.validFrom ?? new Date(), valid_until: input.validUntil, category: input.category,
            // Off until staff switch it on, so a typo is never redeemable.
            active: false,
        },
    });
    await logAdminAction({ action: 'voucher_created', adminId: actor.id, adminEmail: actor.email, actorRole: actor.role,
        targetId: row.id, newValue: { code: row.code, type: row.discount_type, value: input.discountValue } });
    return row;
}

export async function updateVoucher(id: string, input: z.infer<typeof voucherUpdate>, actor: StaffActor) {
    const before = await prisma.vouchers.findUnique({ where: { id } });
    if (!before) throw new AppError(404, 'Voucher not found', 'NOT_FOUND');
    const row = await prisma.vouchers.update({
        where: { id },
        data: {
            ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.usageLimit === undefined ? {} : { usage_limit: input.usageLimit }),
            ...(input.validUntil === undefined ? {} : { valid_until: input.validUntil }),
            ...(input.minBookingAmount === undefined ? {} : { min_booking_amount: input.minBookingAmount }),
            ...(input.maxDiscountAmount === undefined ? {} : { max_discount_amount: input.maxDiscountAmount }),
            ...(input.active === undefined ? {} : { active: input.active }),
            updated_at: new Date(),
        },
    });
    await logAdminAction({ action: 'voucher_updated', adminId: actor.id, adminEmail: actor.email, actorRole: actor.role,
        targetId: id, previousValue: { active: before.active, usage_limit: before.usage_limit, valid_until: before.valid_until },
        newValue: { active: row.active, usage_limit: row.usage_limit, valid_until: row.valid_until } });
    return row;
}

/** Only a code nobody has used can be deleted. */
export async function deleteVoucher(id: string, actor: StaffActor) {
    const voucher = await prisma.vouchers.findUnique({ where: { id }, select: { code: true } });
    if (!voucher) throw new AppError(404, 'Voucher not found', 'NOT_FOUND');
    const used = await prisma.voucher_usage.count({ where: { voucher_id: id } });
    if (used > 0) throw new AppError(409, `${voucher.code} has been used ${used} time${used === 1 ? '' : 's'}. Switch it off instead.`, 'VOUCHER_IN_USE');
    await prisma.vouchers.delete({ where: { id } });
    await logAdminAction({ action: 'voucher_deleted', adminId: actor.id, adminEmail: actor.email, actorRole: actor.role,
        targetId: id, previousValue: { code: voucher.code } });
    return { deleted: true };
}
