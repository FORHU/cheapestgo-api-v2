import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth } from '@/middleware/auth.middleware';
import { canonicalBrandName } from '@/lib/brand';
import { SupportService } from '@/services/support.service';
import { SupportRepository } from '@/repositories/support.repository';
import { AppError } from '@/middleware/error.middleware';
import { openEventStream } from '@/lib/support/stream';
import multer from 'multer';
import { MAX_ATTACHMENT_BYTES } from '@/lib/support/attachments';
import { privateAttachmentResponse, sendAttachment } from '@/lib/support/sendAttachment';
import { issueAttachmentTicket, redeemAttachmentTicket } from '@/lib/support/attachmentTicket';
import { attachmentsConfigured } from '@/lib/support/attachmentStorage';

/**
 * In memory, not on disk.
 *
 * The file is checked by its own bytes and handed straight to S3, so writing it to the
 * container's filesystem first would only create a second copy of a customer's passport page
 * for a temp-file cleaner to worry about. Capped at the same size the service enforces, so an
 * oversized upload is refused before it is buffered rather than after.
 */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 } });
import { searchRateLimit } from '@/middleware/rate-limit.middleware';
import { getSupportAvailability } from '@/lib/support/availability';
import { typicalReplyMinutes } from '@/lib/support/replyTimes';
import { nextOpening } from '@/lib/support/hours';

/**
 * The customer's side of a Support Chat.
 *
 * Authenticated throughout, which is ADR-0032 rather than a default: a Support Chat is
 * answered inside the app, so one started by someone with no account is one an Agent answers
 * into a void. The Agent's inbox and the Support Desk are a separate surface under /admin and
 * are not reachable from here.
 */
const router: Router = Router();
const svc = new SupportService();

/**
 * Whether a person can be reached right now, and the published hours.
 *
 * Public, and before the auth gate: it says nothing about any conversation, only when the desk
 * is open, which is the same answer for everyone. `nextOpening` is carried whether open or
 * shut, so the widget can say when someone will pick up a message written overnight.
 */
router.get('/availability', searchRateLimit, async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const { humanAvailable, hours } = await getSupportAvailability();
        const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: hours.timezone })
            .format(new Date()).toLowerCase() as keyof typeof hours.days;
        const window = hours.days[day];
        return res.json({ success: true, data: {
            hoursToday: window ? `${window.open}–${window.close} (${hours.timezone})` : null,
            typicalMinutes: humanAvailable ? await typicalReplyMinutes(canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME)).catch(() => null) : null,
            humanAvailable, hours, nextOpening: nextOpening(hours, new Date()),
            // So the widget can hide the paperclip rather than offer an upload that would be
            // refused: a bucket is deployment configuration, not something a customer can fix.
            attachments: attachmentsConfigured(),
        } });
    } catch (err) { next(err); }
});

router.use('/attachments', privateAttachmentResponse);

// Installed mobile apps open the file in a separate browser that has no app session.
router.get('/attachments/:id/open', async (req, res, next) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        // A link preview performing HEAD must not spend the customer's ticket.
        if (req.method === 'HEAD') return res.set('Allow', 'GET').sendStatus(405);
        const userId = await redeemAttachmentTicket(id, req.query.ticket);
        if (!userId) throw new AppError(404, 'Attachment link expired. Reopen the file from your chat.', 'NOT_FOUND');
        await sendAttachment(res, await svc.readableAttachment({ id: userId }, id));
    } catch (err) { next(err); }
});

router.use(requireAuth);

/** Open a conversation, or resume the one already open. Idempotent by design. */
router.post('/conversation', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { locale } = z.object({ locale: z.string().optional() }).parse(req.body ?? {});
        const result = await svc.openConversation(
            req.user!.sub,
            locale ?? req.headers['accept-language'],
            canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME),
        );
        return res.status(result.created ? 201 : 200).json({ success: true, data: result.conversation });
    } catch (err) { next(err); }
});

/** The caller's conversation and its transcript. `null` when they have never opened one. */
router.get('/conversation', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const found = await svc.getConversation(req.user!.sub, z.string().uuid().optional().parse(req.query.case));
        return res.json({ success: true, data: found });
    } catch (err) { next(err); }
});

/**
 * The customer's live stream.
 *
 * Scoped to their own conversation, and resolved here rather than taken from the query string:
 * a stream is a subscription, and one a caller can point at any id is a way to read a stranger's
 * chat as it is written.
 */
router.get('/stream', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const found = await svc.getConversation(req.user!.sub, z.string().uuid().optional().parse(req.query.case));
        if (!found) {
            // Nothing to follow yet. Said plainly so the widget can wait rather than retry.
            return res.status(204).end();
        }
        await openEventStream(res, {
            conversationId: found.conversation.id,
            // The customer sees messages and resolution. Staff assignments and notes stay internal.
            relay: (event) => event.messageId !== null || event.status === 'resolved' || event.status === 'case_updated',
        });
    } catch (err) { next(err); }
});

/**
 * What the widget offered, and what the customer did with it (ADR-0043).
 *
 * A counter, and answered like one: 204 whether or not it stored anything. A customer is asking
 * a question, not filing a report, and a widget that surfaced "could not save" for bookkeeping
 * would be telling them about our problems. The ids are checked so the table cannot be filled
 * with arbitrary strings, but a rejected one is still not the customer's business.
 */
router.post('/suggestions', async (req: Request, res: Response) => {
    try {
        const { articleId, outcome, locale } = z.object({
            articleId: z.enum(['confirmation', 'refunds', 'changes', 'priceGap', 'payment']),
            outcome:   z.enum(['shown', 'opened', 'solved', 'sent_anyway']),
            locale:    z.string().max(10),
        }).parse(req.body ?? {});

        const found = await svc.getConversation(req.user!.sub);
        if (found) {
            await new SupportRepository().recordSuggestionEvent({
                conversationId: found.conversation.id, articleId, outcome, locale,
            });
        }
    } catch {
        // Deliberately swallowed; see above.
    }
    return res.status(204).end();
});

/**
 * Attach a file to a conversation, before the message that carries it.
 *
 * Uploaded first because the bytes are the slow part: a customer should be able to attach while
 * they are still typing, and the send that follows only names the ids.
 */
router.post('/conversation/:id/attachments', upload.single('file'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (!attachmentsConfigured()) {
            throw new AppError(503, 'Attachments are not available right now.', 'SUPPORT_ATTACHMENTS_OFF');
        }
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const file = (req as Request & { file?: { buffer: Buffer; originalname: string } }).file;
        if (!file) throw new AppError(400, 'No file was sent.', 'VALIDATION_ERROR');

        const stored = await svc.uploadAttachment({
            actor: { id: req.user!.sub }, conversationId: id,
            fileName: file.originalname, bytes: file.buffer, as: 'guest', followUp: req.query.followUp === '1',
        });
        return res.status(201).json({ success: true, data: stored });
    } catch (err) { next(err); }
});

router.get('/attachments/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const userId = req.user!.sub;
        const attachment = await svc.readableAttachment({ id: userId }, id);
        // Native redirectTarget sends this header. Customer and staff browser links are plain navigations.
        if (req.method === 'GET' && req.get('X-Requested-By') === 'cheapestgo-client' && !req.get('Sec-Fetch-Mode')) {
            const ticket = await issueAttachmentTicket(id, userId);
            return res.redirect(302, `${req.baseUrl}/attachments/${id}/open?ticket=${ticket}`);
        }
        await sendAttachment(res, attachment);
    } catch (err) { next(err); }
});

router.post('/conversation/:id/read', async (req, res, next) => {
    try {
        await new SupportRepository().markReplyRead(z.string().uuid().parse(req.params.id), req.user!.sub,
            z.string().uuid().parse(req.body?.messageId));
        res.json({ success: true });
    } catch (err) { next(err); }
});

router.post('/conversation/:id/messages', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id }   = z.object({ id: z.string().uuid() }).parse(req.params);
        const { body, attachmentIds, followUp } = z.object({
            followUp: z.boolean().optional(),
            body:          z.string().min(1).max(4000),
            attachmentIds: z.array(z.string().uuid()).max(5).optional(),
        }).parse(req.body ?? {});
        const message = await svc.sendMessage(req.user!.sub, id, body, attachmentIds ?? [], followUp);
        return res.status(201).json({ success: true, data: message });
    } catch (err) { next(err); }
});

/**
 * Ask for a person.
 *
 * Not gated by Support Hours — they decide what the customer is promised, not whether the
 * queue takes the chat. Pressing twice returns the same state rather than an error.
 */
router.post('/conversation/escalate', async (req: Request, res: Response, next: NextFunction) => {
    try {
        return res.json({ success: true, data: await svc.escalate(req.user!.sub) });
    } catch (err) { next(err); }
});

// ── Chat Reference: reading back a finished chat ───────────────────────────────

router.get('/conversation/history', async (req: Request, res: Response, next: NextFunction) => {
    try {
        return res.json({ success: true, data: await svc.pastConversations(req.user!.sub) });
    } catch (err) { next(err); }
});

/**
 * One finished chat by its Chat Reference.
 *
 * Declared after `/conversation/history` so the literal wins; Express would otherwise let
 * `:reference` swallow it. The reference grants nothing — see the service.
 */
router.get('/conversation/history/:reference', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { reference } = z.object({ reference: z.string().min(1).max(64) }).parse(req.params);
        return res.json({ success: true, data: await svc.pastConversation(req.user!.sub, reference) });
    } catch (err) { next(err); }
});

// ── Linked Bookings ────────────────────────────────────────────────────────────

/**
 * The customer choosing which of their trips this chat is about.
 *
 * Only their own, enforced in the service: the point of attaching a trip is that an Agent
 * can trust it without asking, and a reference somebody typed from memory is exactly what
 * that trust must not rest on.
 */
router.get('/conversation/bookings', async (req: Request, res: Response, next: NextFunction) => {
    try {
        return res.json({ success: true, data: await svc.customerTrips(req.user!.sub) });
    } catch (err) { next(err); }
});

router.post('/conversation/bookings', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { bookingReference } = z.object({ bookingReference: z.string().min(1).max(64) }).parse(req.body ?? {});
        const data = await svc.linkOwnBooking(req.user!.sub, bookingReference);
        return res.status(201).json({ success: true, data });
    } catch (err) { next(err); }
});

router.delete('/conversation/bookings/:reference', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { reference } = z.object({ reference: z.string().min(1).max(64) }).parse(req.params);
        return res.json({ success: true, data: await svc.unlinkOwnBooking(req.user!.sub, reference) });
    } catch (err) { next(err); }
});

export default router;
