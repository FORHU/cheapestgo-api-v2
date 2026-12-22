import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ vouchers: [] as any[], usage: 0, audit: [] as any[] }));
vi.mock('@/lib/prisma', () => ({
    prisma: {
        vouchers: {
            findUnique: vi.fn(async ({ where }: any) => db.vouchers.find(v => (where.id ? v.id === where.id : v.code === where.code)) ?? null),
            create: vi.fn(async ({ data }: any) => { const row = { id: 'v' + (db.vouchers.length + 1), ...data }; db.vouchers.push(row); return row; }),
            update: vi.fn(async ({ where, data }: any) => {
                const i = db.vouchers.findIndex(v => v.id === where.id);
                db.vouchers[i] = { ...db.vouchers[i], ...data };
                return db.vouchers[i];
            }),
            delete: vi.fn(async ({ where }: any) => { db.vouchers = db.vouchers.filter(v => v.id !== where.id); }),
        },
        voucher_usage: { count: vi.fn(async () => db.usage) },
    },
}));
vi.mock('@/lib/admin/audit', () => ({ logAdminAction: vi.fn(async (e: any) => { db.audit.push(e); }) }));

import { createVoucher, deleteVoucher, updateVoucher, voucherInput } from '@/services/vouchers.service';

const actor = { id: 'u1', email: 'marketing@example.test', role: 'admin' };
const valid = { code: 'winter10', discountType: 'percent', discountValue: 10, validUntil: '2027-02-01T00:00:00Z' };

beforeEach(() => { db.vouchers = []; db.usage = 0; db.audit = []; });

describe('promo code input', () => {
    it('refuses a percentage above 100, a bad code and an end before the start', () => {
        expect(voucherInput.safeParse({ ...valid, discountValue: 150 }).success).toBe(false);
        expect(voucherInput.safeParse({ ...valid, code: 'no spaces' }).success).toBe(false);
        expect(voucherInput.safeParse({ ...valid, validFrom: '2027-03-01', validUntil: '2027-02-01' }).success).toBe(false);
    });
});

describe('managing promo codes', () => {
    it('creates a code switched off, in capitals, and refuses a duplicate', async () => {
        const row = await createVoucher(voucherInput.parse(valid), actor);
        expect(row).toMatchObject({ code: 'WINTER10', active: false });
        await expect(createVoucher(voucherInput.parse(valid), actor)).rejects.toMatchObject({ code: 'DUPLICATE_CODE' });
    });

    it('switches a code on and records it', async () => {
        const row = await createVoucher(voucherInput.parse(valid), actor);
        expect((await updateVoucher(row.id, { active: true }, actor)).active).toBe(true);
        expect(db.audit.at(-1)).toMatchObject({ action: 'voucher_updated', newValue: expect.objectContaining({ active: true }) });
    });

    it('deletes an unused code but keeps one travellers have used', async () => {
        const row = await createVoucher(voucherInput.parse(valid), actor);
        db.usage = 3;
        await expect(deleteVoucher(row.id, actor)).rejects.toMatchObject({ code: 'VOUCHER_IN_USE' });
        db.usage = 0;
        await expect(deleteVoucher(row.id, actor)).resolves.toEqual({ deleted: true });
    });
});
