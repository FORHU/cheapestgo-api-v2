import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ rows: [] as any[], audit: [] as any[] }));
vi.mock('@/lib/prisma', () => ({
    prisma: {
        markup_rules: {
            findMany: vi.fn(async () => db.rows),
            findUnique: vi.fn(async ({ where }: any) => db.rows.find(r => r.id === where.id) ?? null),
            create: vi.fn(async ({ data }: any) => {
                const row = { id: 'rule-' + (db.rows.length + 1), created_at: new Date(), updated_at: new Date(), ...data };
                db.rows.push(row);
                return row;
            }),
            update: vi.fn(async ({ where, data }: any) => {
                const i = db.rows.findIndex(r => r.id === where.id);
                db.rows[i] = { ...db.rows[i], ...data };
                return db.rows[i];
            }),
        },
    },
}));
vi.mock('@/lib/admin/audit', () => ({ logAdminAction: vi.fn(async (e: any) => { db.audit.push(e); }) }));

import { createMarkupRule, previewMarkup, ruleInput, updateMarkupRule } from '@/services/markupRules.service';
import { FLIGHT_MARKUP_SPEC, applyMarkup } from '@/lib/pricing';

beforeEach(() => { db.rows = []; db.audit = []; });
const actor = { id: 'u1', email: 'pricing@example.test', role: 'admin' };

describe('markup rule input', () => {
    it('refuses a route on a hotel rule, and an end before the start', () => {
        expect(ruleInput.safeParse({ product: 'hotel', origin: 'MNL', rate: 0.05, flatUsd: 1, cap: 0.2 }).success).toBe(false);
        expect(ruleInput.safeParse({ product: 'flight', rate: 0.05, flatUsd: 1, cap: 0.2,
            startsAt: '2027-01-02', endsAt: '2027-01-01' }).success).toBe(false);
    });

    it('refuses figures beyond the environment bounds', () => {
        expect(ruleInput.safeParse({ product: 'flight', rate: 0.6, flatUsd: 1, cap: 0.2 }).success).toBe(false);
        expect(ruleInput.safeParse({ product: 'flight', rate: 0.05, flatUsd: 80, cap: 0.2 }).success).toBe(false);
    });

    it('upper-cases airport and country codes', () => {
        const parsed = ruleInput.parse({ product: 'flight', origin: 'mnl', destination: 'jp', rate: 0.05, flatUsd: 1, cap: 0.2 });
        expect(parsed).toMatchObject({ origin: 'MNL', destination: 'JP' });
    });
});

describe('changing rules', () => {
    it('creates a rule switched off unless asked, and records who made it', async () => {
        const rule = await createMarkupRule(ruleInput.parse({ product: 'flight', rate: 0.05, flatUsd: 1, cap: 0.2 }), actor);
        expect(rule).toMatchObject({ enabled: false, createdBy: 'pricing@example.test' });
        expect(db.audit[0]).toMatchObject({ action: 'markup_rule_created' });
    });

    it('switches a rule on and keeps the figures it did not change', async () => {
        const rule = await createMarkupRule(ruleInput.parse({ product: 'flight', destination: 'NRT', rate: 0.05, flatUsd: 1, cap: 0.2 }), actor);
        const updated = await updateMarkupRule(rule.id, { enabled: true, rate: 0.04 }, actor);
        expect(updated).toMatchObject({ enabled: true, rate: 0.04, flatUsd: 1, cap: 0.2, destination: 'NRT' });
        expect(db.audit.at(-1)).toMatchObject({ action: 'markup_rule_updated', previousValue: expect.objectContaining({ enabled: false }) });
    });

    it('previews the default, the live rule and a rule that is not switched on yet', async () => {
        await createMarkupRule(ruleInput.parse({ product: 'flight', destination: 'NRT', rate: 0.03, flatUsd: 1, cap: 0.12 }), actor);
        const preview = await previewMarkup({ product: 'flight', brand: 'CheapestGo', origin: 'MNL', destination: 'NRT', baseUsd: 300 });
        expect(preview.default.chargedUsd).toBe(applyMarkup(300, FLIGHT_MARKUP_SPEC, FLIGHT_MARKUP_SPEC.flat).chargedPrice);
        expect(preview.live).toBeNull();
        expect(preview.ifAllEnabled?.chargedUsd).toBe(applyMarkup(300, { rate: 0.03, flat: 1, cap: 0.12 }, 1).chargedPrice);
    });
});
