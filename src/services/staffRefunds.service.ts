import { Prisma, type staff_refunds } from '@prisma/client';
import type Stripe from 'stripe';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { getStripe } from '@/lib/stripe';
import { formatStripeAmount, fromStripeAmount, toStripeAmount } from '@/lib/pricing';
import { logAdminAction, type AuditEvent } from '@/lib/admin/audit';
import { AppError } from '@/middleware/error.middleware';
import { bookingSources } from '@/repositories/adminBookings.repository';

export const refundRequestBody = z
    .object({
        requestId: z.string().uuid(),
        target: z.union([
            z.object({ source: z.enum(bookingSources), bookingId: z.string().uuid() }).strict(),
            z.object({ conversationId: z.string().uuid(), reference: z.string().trim().min(1).max(200) }).strict(),
        ]),
        amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
        currency: z
            .string()
            .regex(/^[a-z]{3}$/i)
            .transform((v) => v.toUpperCase()),
        reason: z.string().trim().min(1).max(1000),
    })
    .strict();
type RequestInput = z.infer<typeof refundRequestBody>;
export type RefundActor = Pick<AuditEvent, 'adminEmail' | 'ip' | 'userAgent' | 'correlationId'> & {
    adminId: string;
    actorRole: string;
};
type Tx = Prisma.TransactionClient;
type Payment = { id: string; source: string; reference: string; payment_intent_id: string | null };
const conflict = (message: string) => new AppError(409, message, 'REFUND_CONFLICT');

export function refundView(row: staff_refunds) {
    return {
        id: row.id,
        bookingId: row.booking_id,
        bookingReference: row.booking_reference,
        amount: formatStripeAmount(Number(row.amount_minor), row.currency),
        currency: row.currency,
        status: row.status,
        attempt: row.attempt,
        reason: row.reason,
        providerReference: row.provider_ref,
        failureReason: row.failure_reason,
        createdAt: row.created_at,
    };
}

async function audit(tx: Tx, row: staff_refunds, actor: Partial<RefundActor>, action: string, previous?: string) {
    await logAdminAction(
        {
            ...actor,
            action,
            targetId: row.id,
            reason: row.reason,
            previousValue: previous ? { status: previous } : undefined,
            newValue: { status: row.status },
            details: {
                resourceType: 'staff_refund',
                bookingId: row.booking_id,
                amountMinor: Number(row.amount_minor),
                currency: row.currency,
                paymentIntent: row.payment_intent_id,
                providerReference: row.provider_ref,
                attempt: row.attempt,
                failure: row.failure_reason,
            },
        },
        tx,
    );
}

async function paymentFor(target: RequestInput['target'], actor: RefundActor, tx: Tx) {
    if ('conversationId' in target) {
        const [thread] = await tx.$queryRaw<{ assigned_admin_id: string | null; status: string }[]>`
            SELECT assigned_admin_id, status FROM support_conversations WHERE id=${target.conversationId}::uuid FOR SHARE`;
        if (
            !thread ||
            thread.status === 'resolved' ||
            (actor.actorRole !== 'admin' && actor.adminId !== thread.assigned_admin_id)
        ) {
            throw new AppError(403, 'An open conversation assigned to you is required.', 'FORBIDDEN');
        }
        const links = await tx.$queryRaw<{ booking_reference: string }[]>`
            SELECT booking_reference FROM support_conversation_bookings WHERE conversation_id=${target.conversationId}::uuid
            AND booking_reference=${target.reference} FOR SHARE`;
        if (!links.length) throw new AppError(403, 'Choose a booking linked to this conversation.', 'FORBIDDEN');
        const rows = await tx.$queryRaw<Payment[]>`
            SELECT id, 'bookings' AS source, booking_reference AS reference, payment_intent_id
            FROM bookings WHERE booking_reference=${target.reference}
            UNION ALL SELECT id, 'flight_bookings', booking_reference, payment_intent_id
            FROM flight_bookings WHERE booking_reference=${target.reference}`;
        if (rows.length !== 1) throw conflict('This reference must identify one recorded booking.');
        return rows[0];
    }
    // Table and column fragments come only from the validated source enum.
    const reference = {
        bookings: 'booking_id',
        flight_bookings: 'booking_reference',
        hotel_bookings: 'booking_reference',
        booking_sessions: 'booking_reference',
        golf_bookings: 'reference',
    }[target.source];
    const [row] = await tx.$queryRaw<Payment[]>`
        SELECT id, ${target.source}::text AS source, COALESCE(${Prisma.raw(reference)}, id::text) AS reference, payment_intent_id
        FROM ${Prisma.raw(target.source)} WHERE id=${target.bookingId}::uuid FOR SHARE`;
    if (!row) throw new AppError(404, 'Booking not found.', 'NOT_FOUND');
    return row;
}

function minorAmount(input: RequestInput) {
    const amount = Number(input.amount);
    let minor: number;
    try {
        minor = toStripeAmount(amount, input.currency);
    } catch {
        throw new AppError(400, 'Unsupported payment currency.', 'VALIDATION_ERROR');
    }
    if (minor <= 0 || !Number.isSafeInteger(minor) || fromStripeAmount(minor, input.currency) !== amount) {
        throw new AppError(400, 'Enter a positive amount in the currency of the charge.', 'VALIDATION_ERROR');
    }
    return minor;
}

export async function requestRefund(input: RequestInput, actor: RefundActor) {
    const minor = minorAmount(input);
    const conversationId = 'conversationId' in input.target ? input.target.conversationId : null;
    // Look up the charge server-side. Neither entry point accepts a caller-supplied PaymentIntent.
    const resolve = (tx: Tx) => paymentFor(input.target, actor, tx);
    const booking = await prisma.$transaction(resolve);
    if (!booking.payment_intent_id) throw conflict('This booking has no recorded Stripe payment.');
    function replay(row: staff_refunds) {
        if (
            row.requested_by !== actor.adminId ||
            row.booking_source !== booking.source ||
            row.booking_id !== booking.id ||
            row.payment_intent_id !== booking.payment_intent_id ||
            Number(row.amount_minor) !== minor ||
            row.currency !== input.currency ||
            row.reason !== input.reason ||
            row.conversation_id !== conversationId
        )
            throw conflict('Request ID already used.');
        return refundView(row);
    }
    const previous = await prisma.staff_refunds.findUnique({ where: { id: input.requestId } });
    if (previous) return replay(previous);
    const intent = await getStripe().paymentIntents.retrieve(booking.payment_intent_id, { expand: ['latest_charge'] });
    const charge = intent.latest_charge;
    if (
        intent.currency.toUpperCase() !== input.currency ||
        !charge ||
        typeof charge === 'string' ||
        minor > charge.amount_captured - charge.amount_refunded
    )
        throw conflict('Check the currency and remaining captured amount.');
    return prisma.$transaction(async (tx) => {
        const current = await resolve(tx);
        if (current.id !== booking.id || current.payment_intent_id !== intent.id)
            throw conflict('The booking payment changed.');
        const inserted = await tx.staff_refunds.createMany({
            skipDuplicates: true,
            data: {
                id: input.requestId,
                booking_id: booking.id,
                booking_source: booking.source,
                booking_reference: booking.reference,
                conversation_id: conversationId,
                requested_by: actor.adminId,
                reason: input.reason,
                payment_intent_id: intent.id,
                currency: input.currency,
                amount_minor: minor,
            },
        });
        const row = await tx.staff_refunds.findUniqueOrThrow({ where: { id: input.requestId } });
        if (inserted.count) await audit(tx, row, actor, 'refund_requested');
        return replay(row);
    });
}

async function lockedRefund(tx: Tx, id: string) {
    const [row] = await tx.$queryRaw<staff_refunds[]>`SELECT * FROM staff_refunds WHERE id=${id}::uuid FOR UPDATE`;
    if (!row) throw new AppError(404, 'Refund request not found.', 'NOT_FOUND');
    return row;
}

export function approveRefund(id: string, actor: RefundActor) {
    return prisma.$transaction(async (tx) => {
        const row = await lockedRefund(tx, id);
        if (row.status !== 'requested') return refundView(row);
        const approved = await tx.staff_refunds.update({
            where: { id },
            data: {
                status: 'approved',
                approved_by: actor.adminId,
                updated_at: new Date(),
            },
        });
        await audit(tx, approved, actor, 'refund_approved', row.status);
        return refundView(approved);
    });
}

/** Called both for Stripe's immediate response and for a signed refund event. */
export async function recordProviderRefund(
    refund: Pick<
        Stripe.Refund,
        'id' | 'metadata' | 'payment_intent' | 'currency' | 'amount' | 'status' | 'failure_reason'
    >,
) {
    const id = refund.metadata?.staffRefundId;
    if (!id || !z.string().uuid().safeParse(id).success) return;
    return prisma.$transaction(async (tx) => {
        const row = await lockedRefund(tx, id);
        const intent = typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id;
        if (
            intent !== row.payment_intent_id ||
            refund.currency.toUpperCase() !== row.currency ||
            refund.amount !== Number(row.amount_minor) ||
            String(row.attempt) !== refund.metadata?.attempt ||
            (row.provider_ref && row.provider_ref !== refund.id)
        )
            return;
        const status =
            refund.status === 'succeeded'
                ? 'complete'
                : refund.status === 'failed' || refund.status === 'canceled'
                  ? 'failed'
                  : 'pending';
        // An old pending event must not reopen a settled attempt. Stripe may report a
        // previously successful refund returned by the bank, in which case failure wins.
        if (
            !['processing', 'pending', 'complete'].includes(row.status) ||
            (row.status === 'complete' && status !== 'failed') ||
            (row.status === status && row.provider_ref)
        )
            return;
        const updated = await tx.staff_refunds.update({
            where: { id },
            data: {
                provider_ref: refund.id,
                status,
                updated_at: new Date(),
                failure_reason: status === 'failed' ? (refund.failure_reason ?? refund.status) : null,
            },
        });
        await audit(tx, updated, { actorRole: 'stripe' }, `refund_${status}`, row.status);
        if (updated.conversation_id && (status === 'complete' || row.status === 'complete')) {
            const event = JSON.stringify({ c: updated.conversation_id, m: null, status: 'case_updated' });
            await tx.$executeRaw`SELECT pg_notify('support_chat', ${event})`;
        }
    });
}

export async function executeRefund(id: string, expectedAttempt: number, actor: RefundActor) {
    const row = await prisma.$transaction(async (tx) => {
        const current = await lockedRefund(tx, id);
        if (current.status === 'requested') throw conflict('Approval is required before execution.');
        if (current.attempt !== expectedAttempt || !['approved', 'failed'].includes(current.status)) return current;
        const updated = await tx.staff_refunds.update({
            where: { id },
            data: {
                status: 'processing',
                attempt: { increment: 1 },
                attempt_started_at: new Date(),
                executed_by: actor.adminId,
                updated_at: new Date(),
                provider_ref: null,
                failure_reason: null,
            },
        });
        await audit(tx, updated, actor, 'refund_execution_started', current.status);
        return updated;
    });
    if (row.status === 'pending' && row.provider_ref && expectedAttempt === row.attempt) {
        await recordProviderRefund(await getStripe().refunds.retrieve(row.provider_ref));
        return refundView(await prisma.staff_refunds.findUniqueOrThrow({ where: { id } }));
    }
    if (row.status !== 'processing') return refundView(row);
    const key = `staff-refund:${row.payment_intent_id}:${id}:${row.attempt}`;
    const stripe = getStripe();
    if (Date.now() - row.attempt_started_at!.getTime() >= 23 * 3600_000) {
        // Stripe can discard an idempotency key after 24 hours. After a lost response,
        // reconcile by metadata instead of issuing a second provider request.
        for await (const refund of stripe.refunds.list({ payment_intent: row.payment_intent_id, limit: 100 })) {
            if (refund.metadata?.staffRefundId === id && refund.metadata?.attempt === String(row.attempt)) {
                await recordProviderRefund(refund);
                return refundView(await prisma.staff_refunds.findUniqueOrThrow({ where: { id } }));
            }
        }
        throw conflict(
            'Stripe has not confirmed this attempt. Reconcile the original payment before issuing another refund.',
        );
    }
    let refund: Stripe.Refund | undefined;
    try {
        refund = await stripe.refunds.create(
            {
                payment_intent: row.payment_intent_id,
                amount: Number(row.amount_minor),
                metadata: { staffRefundId: id, attempt: String(row.attempt) },
            },
            { idempotencyKey: key },
        );
    } catch (err) {
        const failureResponse = err as { type?: string; statusCode?: number; code?: string };
        const definitive =
            failureResponse?.type === 'StripeCardError' ||
            (failureResponse?.type === 'StripeInvalidRequestError' &&
                failureResponse.statusCode === 400 &&
                failureResponse.code !== 'idempotency_key_in_use');
        const failure =
            definitive && err instanceof Error
                ? err.message
                : 'Awaiting confirmation from Stripe. Retry to check this attempt.';
        await prisma.$transaction(async (tx) => {
            const current = await lockedRefund(tx, id);
            if (
                current.attempt !== row.attempt ||
                current.status !== 'processing' ||
                current.failure_reason === failure
            )
                return;
            const updated = await tx.staff_refunds.update({
                where: { id },
                data: {
                    status: definitive ? 'failed' : 'processing',
                    failure_reason: failure,
                    updated_at: new Date(),
                },
            });
            await audit(
                tx,
                updated,
                actor,
                definitive ? 'refund_failed' : 'refund_confirmation_unknown',
                current.status,
            );
        });
    }
    if (refund) await recordProviderRefund(refund);
    return refundView(await prisma.staff_refunds.findUniqueOrThrow({ where: { id } }));
}
