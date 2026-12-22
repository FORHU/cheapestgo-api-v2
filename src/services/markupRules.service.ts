import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { logAdminAction } from '@/lib/admin/audit';
import { AppError } from '@/middleware/error.middleware';
import { applyMarkup } from '@/lib/pricing';
import { defaultSpec, forgetMarkupRules, markupProducts, matchRule, specOf, type MarkupRule } from '@/lib/markupRules';

export interface StaffActor { id?: string; email?: string; role?: string }

const code = z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/, 'Use a 3-letter airport or a 2-letter country code').nullable().optional();
const percent = (max: number) => z.number().min(0).max(max);

export const ruleInput = z.object({
    product:     z.enum(markupProducts),
    brand:       z.enum(['CheapestGo', 'AirangGo']).nullable().optional(),
    origin:      code,
    destination: code,
    /** Decimals, as the pricing module stores them: 0.05 is 5%. */
    rate:        percent(0.5),
    flatUsd:     z.number().min(0).max(50),
    cap:         percent(1),
    startsAt:    z.coerce.date().nullable().optional(),
    endsAt:      z.coerce.date().nullable().optional(),
    note:        z.string().trim().max(300).nullable().optional(),
}).strict().superRefine((r, ctx) => {
    if (r.product === 'hotel' && (r.origin || r.destination)) {
        ctx.addIssue({ code: 'custom', message: 'Hotel rules apply by brand and dates only.', path: ['origin'] });
    }
    if (r.startsAt && r.endsAt && r.endsAt <= r.startsAt) {
        ctx.addIssue({ code: 'custom', message: 'The end must be after the start.', path: ['endsAt'] });
    }
});
export type RuleInput = z.infer<typeof ruleInput>;

const view = (r: any) => ({
    id: r.id, product: r.product, brand: r.brand, origin: r.origin, destination: r.destination,
    rate: Number(r.rate), flatUsd: Number(r.flat_usd), cap: Number(r.cap),
    startsAt: r.starts_at, endsAt: r.ends_at, enabled: r.enabled, note: r.note,
    createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const columns = (r: RuleInput) => ({
    product: r.product, brand: r.brand ?? null, origin: r.origin ?? null, destination: r.destination ?? null,
    rate: r.rate, flat_usd: r.flatUsd, cap: r.cap, starts_at: r.startsAt ?? null, ends_at: r.endsAt ?? null, note: r.note ?? null,
});

export async function listMarkupRules() {
    const rows = await prisma.markup_rules.findMany({ orderBy: [{ product: 'asc' }, { updated_at: 'desc' }] });
    return {
        defaults: { flight: defaultSpec('flight'), hotel: defaultSpec('hotel') },
        rules: rows.map(view),
    };
}

/** New rules start disabled unless staff say otherwise, so a typo is never live on save. */
export async function createMarkupRule(input: RuleInput & { enabled?: boolean }, actor: StaffActor) {
    const row = await prisma.markup_rules.create({
        data: { ...columns(input), enabled: input.enabled ?? false, created_by: actor.email ?? actor.id ?? null },
    });
    forgetMarkupRules();
    await logAdminAction({ action: 'markup_rule_created', adminId: actor.id, adminEmail: actor.email, actorRole: actor.role,
        targetId: row.id, newValue: view(row) });
    return view(row);
}

export async function updateMarkupRule(id: string, input: Partial<RuleInput> & { enabled?: boolean }, actor: StaffActor) {
    const before = await prisma.markup_rules.findUnique({ where: { id } });
    if (!before) throw new AppError(404, 'Markup rule not found', 'NOT_FOUND');
    const current: RuleInput = {
        product: before.product as RuleInput['product'], brand: before.brand as RuleInput['brand'],
        origin: before.origin, destination: before.destination, rate: Number(before.rate), flatUsd: Number(before.flat_usd),
        cap: Number(before.cap), startsAt: before.starts_at, endsAt: before.ends_at, note: before.note,
    };
    const { enabled: _enabled, ...changes } = input;
    const merged = ruleInput.parse({ ...current, ...stripUndefined(changes) });
    const row = await prisma.markup_rules.update({
        where: { id },
        data: { ...columns(merged), ...(input.enabled === undefined ? {} : { enabled: input.enabled }), updated_at: new Date() },
    });
    forgetMarkupRules();
    await logAdminAction({ action: 'markup_rule_updated', adminId: actor.id, adminEmail: actor.email, actorRole: actor.role,
        targetId: id, previousValue: view(before), newValue: view(row) });
    return view(row);
}

function stripUndefined<T extends object>(o: T): Partial<T> {
    return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export const previewInput = z.object({
    product:     z.enum(markupProducts),
    brand:       z.enum(['CheapestGo', 'AirangGo']),
    origin:      z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
    originCountry:      z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(),
    destination: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
    destinationCountry: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(),
    baseUsd:     z.number().positive().max(1_000_000),
}).strict();

/**
 * What a USD base price would be charged, under the default and under today's rules — every
 * rule, enabled or not, so staff can see what a rule would do before switching it on. Flights
 * use the flight formula directly; hotels also have a minimum margin, so their real charge can
 * be higher than shown here.
 */
export async function previewMarkup(input: z.infer<typeof previewInput>) {
    const rows = await prisma.markup_rules.findMany();
    const rules: MarkupRule[] = rows.map(r => ({ id: r.id, product: r.product, brand: r.brand, origin: r.origin,
        destination: r.destination, rate: Number(r.rate), flatUsd: Number(r.flat_usd), cap: Number(r.cap),
        startsAt: r.starts_at, endsAt: r.ends_at, enabled: r.enabled, updatedAt: r.updated_at }));
    const ctx = { product: input.product, brand: input.brand,
        origin: { airport: input.origin ?? null, country: input.originCountry ?? null },
        destination: { airport: input.destination ?? null, country: input.destinationCountry ?? null } };
    const live = matchRule(rules, ctx);
    const ifEnabled = matchRule(rules.map(r => ({ ...r, enabled: true })), ctx);
    const price = (spec: ReturnType<typeof specOf>) => applyMarkup(input.baseUsd, spec, spec.flat).chargedPrice;
    const fallback = defaultSpec(input.product);
    return {
        baseUsd: input.baseUsd,
        default: { spec: fallback, chargedUsd: price(fallback) },
        live: live ? { ruleId: live.id, spec: specOf(live), chargedUsd: price(specOf(live)) } : null,
        ifAllEnabled: ifEnabled && ifEnabled.id !== live?.id
            ? { ruleId: ifEnabled.id, spec: specOf(ifEnabled), chargedUsd: price(specOf(ifEnabled)) } : null,
    };
}
