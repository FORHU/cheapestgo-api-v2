import { z } from 'zod';
import { getStripe } from '@/lib/stripe';
import { formatStripeAmount } from '@/lib/pricing';
import { bookingsForIntents } from '@/repositories/payments.repository';
import { attributedBrand, attributedPaymentIds, staffBrand } from '@/lib/admin/staffBrand';
import { prisma } from '@/lib/prisma';

export const activityQuery = z
    .object({
        kind: z.enum(['intents', 'charges', 'disputes']),
        brand: staffBrand.optional(),
        cursor: z
            .string()
            .regex(/^(pi|ch|py|dp)_[a-zA-Z0-9]+$/)
            .optional(),
        status: z.string().trim().max(64).optional(),
        currency: z
            .string()
            .regex(/^[a-z]{3}$/i)
            .optional(),
        amount: z
            .string()
            .regex(/^\d{1,12}(\.\d{1,2})?$/)
            .optional(),
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
    })
    .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to), 'End date precedes start date');

type ActivityQuery = z.infer<typeof activityQuery>;
const stripeId = (v: string | { id: string } | null) => (typeof v === 'string' ? v : (v?.id ?? null));

async function readBatch(q: ActivityQuery, cursor?: string) {
    const stripe = getStripe();
    const params = {
        limit: 100,
        starting_after: cursor,
        created:
            q.from || q.to
                ? {
                      gte: q.from ? Math.floor(Date.parse(q.from) / 1000) : undefined,
                      lte: q.to ? Math.floor(Date.parse(q.to) / 1000) : undefined,
                  }
                : undefined,
    };
    if (q.kind === 'intents') {
        const result = await stripe.paymentIntents.list(params);
        return {
            more: result.has_more,
            rows: result.data.map((i) => ({
                id: i.id,
                brand: attributedBrand(i.metadata?.brand, i.metadata?.bookingReference),
                intent: i.id,
                status: i.status,
                live: i.livemode,
                created: i.created,
                currency: i.currency,
                amount: formatStripeAmount(i.amount, i.currency),
                capturable: formatStripeAmount(i.amount_capturable, i.currency),
                captured: formatStripeAmount(i.amount_received, i.currency),
            })),
        };
    }
    if (q.kind === 'charges') {
        const result = await stripe.charges.list(params);
        return {
            more: result.has_more,
            rows: result.data.map((c) => ({
                id: c.id,
                brand: attributedBrand(c.metadata?.brand, c.metadata?.bookingReference),
                intent: stripeId(c.payment_intent),
                status: c.status,
                live: c.livemode,
                created: c.created,
                currency: c.currency,
                amount: formatStripeAmount(c.amount, c.currency),
                capturable: null,
                captured: formatStripeAmount(c.amount_captured, c.currency),
            })),
        };
    }
    const result = await stripe.disputes.list(params);
    return {
        more: result.has_more,
        rows: result.data.map((d) => ({
            id: d.id,
            brand: attributedBrand(d.metadata?.brand, d.metadata?.bookingReference),
            intent: stripeId(d.payment_intent),
            status: d.status,
            live: d.livemode,
            created: d.created,
            currency: d.currency,
            amount: formatStripeAmount(d.amount, d.currency),
            capturable: null,
            captured: null,
        })),
    };
}

/** Dates are filtered at Stripe. Bound sparse searches per request and resume from the last inspected object. */
export async function stripeActivity(q: ActivityQuery) {
    type Row = Awaited<ReturnType<typeof readBatch>>['rows'][number];
    const rows: Row[] = [];
    let next = q.cursor;
    for (let batch = 0; batch < 3; batch++) {
        const { more, rows: candidates } = await readBatch(q, next);
        const scoped = q.brand && q.brand !== 'All';
        const unattributed = candidates.flatMap(r => !r.brand && r.intent ? [r.intent] : []);
        const local = q.brand && scoped && unattributed.length ? await prisma.$queryRaw<{ payment_intent_id: string }[]>(
            attributedPaymentIds(q.brand, unattributed)) : [];
        const matching = new Set(local.map(b => b.payment_intent_id));
        for (const [index, r] of candidates.entries()) {
            if (
                (!scoped || (r.brand ? r.brand === q.brand : r.intent && matching.has(r.intent))) &&
                (!q.status || r.status === q.status) &&
                (!q.currency || q.currency.toLowerCase() === r.currency) &&
                (!q.amount || Number(r.amount) === Number(q.amount))
            )
                rows.push(r);
            if (rows.length === 25) {
                next = more || index < candidates.length - 1 ? r.id : undefined;
                break;
            }
        }
        if (rows.length === 25) break;
        next = more ? candidates.at(-1)?.id : undefined;
        if (!next) break;
    }
    const ids = [...new Set(rows.flatMap((r) => (r.intent ? [r.intent] : [])))];
    const bookings = q.brand && q.brand !== 'All' ? await bookingsForIntents(ids, q.brand) : await bookingsForIntents(ids);
    return {
        items: rows.map((r) => ({
            ...r,
            bookings: bookings.filter((b) => b.intent === r.intent).map((b) => ({ id: b.id, reference: b.reference })),
        })),
        next: next ?? null,
    };
}
