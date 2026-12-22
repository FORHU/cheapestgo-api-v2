import { Prisma, type persona_routing_override } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { logAdminAction, type AuditEvent } from '@/lib/admin/audit';
import { staffBrand } from '@/lib/admin/staffBrand';
import { config } from '@/config';

const label = z.string().trim().min(1).max(160);
export const personaId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
const toolOverrides = z.record(personaId, label).refine(v => Object.keys(v).length <= 100);
export const routingInput = z.discriminatedUnion('routingMode', [
    z.object({ routingMode: z.literal('auto'), pinnedModel: z.null().optional(), toolOverrides }),
    z.object({ routingMode: z.literal('manual'), pinnedModel: label, toolOverrides }),
]);

function rule(row: persona_routing_override) {
    return { persona: row.persona, routingMode: row.routing_mode, pinnedModel: row.pinned_model,
        toolOverrides: row.tool_overrides };
}

export async function routingRules() {
    const rows = await prisma.persona_routing_override.findMany({ orderBy: { persona: 'asc' } });
    return rows.map(rule);
}

export async function adminRules() {
    const rows = await prisma.persona_routing_override.findMany({ orderBy: { persona: 'asc' } });
    const items = rows.map(row => ({ ...rule(row), updatedBy: row.updated_by_email, updatedAt: row.updated_at }));
    if (!items.some(row => row.persona === 'travel')) {
        return { defaultModel: config.CHAT_WONDER_MODEL, items: [
            { persona: 'travel', routingMode: 'auto', pinnedModel: null, toolOverrides: {}, updatedBy: null, updatedAt: null }, ...items] };
    }
    return { defaultModel: config.CHAT_WONDER_MODEL, items };
}

export async function saveRouting(persona: string, input: z.infer<typeof routingInput>,
    actor: AuditEvent & { adminId: string; adminEmail: string }) {
    return prisma.$transaction(async tx => {
        // Also serialize first-time edits, when there is no existing row to lock.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${persona}, 0))`;
        const prior = await tx.persona_routing_override.findUnique({ where: { persona } });
        const values = { routing_mode: input.routingMode, pinned_model: input.pinnedModel ?? null,
            tool_overrides: input.toolOverrides, updated_at: new Date(),
            updated_by: actor.adminId, updated_by_email: actor.adminEmail };
        const row = await tx.persona_routing_override.upsert({ where: { persona },
            create: { persona, ...values }, update: values });
        await logAdminAction({ ...actor, targetId: persona, previousValue: prior ? rule(prior) : null,
            newValue: rule(row) }, tx);
        return { ...rule(row), updatedBy: row.updated_by_email, updatedAt: row.updated_at };
    });
}

const tokens = z.number().int().min(0).max(2147483647);
export const usageInput = z.object({
    turnId: label, conversationId: label, bookingId: label.nullish(),
    brand: z.enum(['CheapestGo', 'AirangGo']).nullish(), persona: personaId, provider: label,
    modelUsed: label, routingMode: label, decisionSource: label,
    inputTokens: tokens, outputTokens: tokens, cachedInputTokens: tokens.default(0),
    estimatedCostUsd: z.number().finite().min(0).lt(10000000000).nullish(), success: z.boolean(),
    createdAt: z.string().datetime({ offset: true }).optional(),
}).refine(input => input.cachedInputTokens <= input.inputTokens, { path: ['cachedInputTokens'], message: 'Cached tokens exceed input tokens' });

export async function recordUsage(input: z.infer<typeof usageInput>) {
    const result = await prisma.llm_usage.createMany({ skipDuplicates: true, data: [{
        turn_id: input.turnId, conversation_id: input.conversationId, booking_id: input.bookingId,
        brand: input.brand, persona: input.persona, provider: input.provider, model_used: input.modelUsed,
        routing_mode: input.routingMode.toLowerCase(), decision_source: input.decisionSource,
        input_tokens: input.inputTokens, output_tokens: input.outputTokens, cached_input_tokens: input.cachedInputTokens,
        estimated_cost_usd: input.estimatedCostUsd, success: input.success,
        created_at: input.createdAt ? new Date(input.createdAt) : undefined,
    }] });
    return { recorded: result.count === 1 };
}

export const usageFilters = z.object({
    from: z.string().date(), to: z.string().date(), persona: label.optional(), model: label.optional(),
    mode: label.optional(), source: label.optional(), brand: staffBrand.default('All'),
}).refine(f => f.from <= f.to, { path: ['to'], message: 'End date must follow start date' });

export async function usageReport(f: z.infer<typeof usageFilters>) {
    const from = new Date(f.from), end = new Date(f.to);
    end.setUTCDate(end.getUTCDate() + 1);
    const clauses = [Prisma.sql`created_at >= ${from} AND created_at < ${end}`];
    if (f.brand !== 'All') clauses.push(Prisma.sql`brand = ${f.brand}`);
    if (f.persona) clauses.push(Prisma.sql`persona = ${f.persona}`);
    if (f.model) clauses.push(Prisma.sql`model_used = ${f.model}`);
    if (f.mode) clauses.push(Prisma.sql`routing_mode = ${f.mode.toLowerCase()}`);
    if (f.source) clauses.push(Prisma.sql`decision_source = ${f.source}`);
    const where = Prisma.join(clauses, ' AND ');
    type Totals = { turns: number; tokens: number; cost: number | null; missingCosts: number; sessions: number; bookings: number };
    type Model = { model: string; turns: number; cost: number | null };
    type Turn = { id: string; at: Date; persona: string; model: string; mode: string; source: string;
        tokens: number; cost: number | null; success: boolean };
    const [[totals], models, recent] = await prisma.$transaction([
        prisma.$queryRaw<Totals[]>`SELECT count(*)::int AS turns,
            coalesce(sum(input_tokens::bigint + output_tokens),0)::float8 AS tokens,
            sum(estimated_cost_usd)::float8 AS cost, count(*) FILTER (WHERE estimated_cost_usd IS NULL)::int AS "missingCosts",
            count(DISTINCT (brand,conversation_id))::int AS sessions,
            count(DISTINCT (brand,booking_id)) FILTER (WHERE booking_id IS NOT NULL)::int AS bookings
            FROM llm_usage WHERE ${where}`,
        prisma.$queryRaw<Model[]>`SELECT model_used AS model, count(*)::int AS turns, sum(estimated_cost_usd)::float8 AS cost
            FROM llm_usage WHERE ${where} GROUP BY model_used ORDER BY turns DESC, model_used LIMIT 10`,
        prisma.$queryRaw<Turn[]>`SELECT turn_id AS id, created_at AS at, persona, model_used AS model,
            routing_mode AS mode, decision_source AS source, input_tokens::float8 + output_tokens AS tokens,
            estimated_cost_usd::float8 AS cost, success FROM llm_usage WHERE ${where}
            ORDER BY created_at DESC, turn_id LIMIT 50`,
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const cost = totals.turns === 0 ? 0 : totals.cost;
    return { totals: { ...totals, cost,
        costPerSession: cost !== null && !totals.missingCosts && totals.sessions ? cost / totals.sessions : null,
        costPerBooking: cost !== null && !totals.missingCosts && totals.bookings ? cost / totals.bookings : null },
        models, recent };
}
