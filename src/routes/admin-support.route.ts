import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requirePermission, withCurrentRole } from '@/middleware/auth.middleware';
import { SupportService, type SupportActor } from '@/services/support.service';
import { AppError } from '@/middleware/error.middleware';
import { logAdminAction } from '@/lib/admin/audit';
import { openEventStream } from '@/lib/support/stream';
import multer from 'multer';
import { MAX_ATTACHMENT_BYTES } from '@/lib/support/attachments';
import { privateAttachmentResponse, sendAttachment } from '@/lib/support/sendAttachment';
import { attachmentsConfigured } from '@/lib/support/attachmentStorage';
import { DEPARTMENTS, departmentForRole } from '@/lib/support/departments';
import { readBrand } from '@/lib/admin/staffBrand';
import { createEscalation, departmentQueue, handleEscalation, threadEscalations } from '@/services/supportEscalations.service';
import { logPermissionRefusal } from '@/lib/auth/permissionLog';

/** Same rules as the customer's upload; see the note there. */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 } });
import { SupportRepository } from '@/repositories/support.repository';
import { getSupportHours, saveSupportHours } from '@/lib/support/availability';

/**
 * The Agent's side of a Support Chat: the queues, and answering.
 *
 * Authenticated but not restricted to admins at the router, unlike the rest of /admin. A
 * Support Agent is not an admin — they answer chats and cannot do anything else here — so the
 * check is per-action in the service, where it can also say *why* it refused: reading is open
 * to every Agent. Assignment and its roster require the Support Manager's assignment grant.
 */
const router: Router = Router();
const svc = new SupportService();

// The role is read from the database for every request here: the service decides what an actor
// may do by `actor.role`, and a token's copy of it outlives a demotion by up to a day.
router.use('/attachments', privateAttachmentResponse);
router.use(requireAuth, withCurrentRole);

const actorOf = (req: Request): SupportActor => ({ id: req.user!.sub, role: req.user!.role });
const auditActor = (req: Request) => ({ adminEmail: req.user!.email, ip: req.ip, userAgent: req.get('user-agent') });
const senderGrant = 'support.conversations.escalate';
const receiverGrant = 'support.escalations.receive';
const receive = requirePermission(receiverGrant, async req => Boolean(departmentForRole(req.user!.role)));
const uuid = z.string().uuid();

router.get('/escalations', receive, async (req, res, next) => {
    try {
        const { status, page } = z.object({ status: z.enum(['open', 'handled']).default('open'),
            page: z.coerce.number().int().min(1).max(1000000).default(1) }).parse(req.query);
        res.json({ success: true, data: await departmentQueue(departmentForRole(req.user!.role)!, status, page, readBrand(req.query.brand)) });
    } catch (err) { next(err); }
});

router.post('/escalations/:id/handle', receive, async (req, res, next) => {
    try {
        const item = await handleEscalation(actorOf(req), departmentForRole(req.user!.role)!, uuid.parse(req.params.id), auditActor(req));
        res.json({ success: true, data: item });
    } catch (err) {
        if (err instanceof AppError && err.statusCode === 404) await logPermissionRefusal(req.user!, receiverGrant, req.originalUrl, 'resource');
        next(err);
    }
});

router.get('/conversations/:id/escalations', requirePermission(senderGrant), async (req, res, next) => {
    try {
        res.json({ success: true, data: await threadEscalations(uuid.parse(req.params.id)) });
    } catch (err) { next(err); }
});

router.post('/conversations/:id/take', requirePermission('support.conversations.reply'), async (req, res, next) => {
    try { await svc.take(actorOf(req), uuid.parse(req.params.id)); res.sendStatus(204); }
    catch (err) { next(err); }
});

router.post('/conversations/:id/progress', requirePermission('support.conversations.reply'), async (req, res, next) => {
    try {
        const input = z.object({ waitingOn: z.enum(['team','hotel','payment','traveler']),
            nextUpdateAt: z.string().datetime().refine(s => Date.parse(s) > Date.now(), 'Choose a future time.').nullable() }).parse(req.body);
        await svc.updateProgress(actorOf(req), uuid.parse(req.params.id), input.waitingOn, input.nextUpdateAt);
        res.sendStatus(204);
    } catch (err) { next(err); }
});

router.post('/conversations/:id/escalations', requirePermission(senderGrant), async (req, res, next) => {
    try {
        const { department, reason } = z.object({ department: z.enum(DEPARTMENTS), reason: z.string().trim().min(1).max(4000) }).parse(req.body);
        const result = await createEscalation(actorOf(req), uuid.parse(req.params.id), department, reason, auditActor(req));
        res.status(result.created ? 201 : 200).json({ success: true, data: result.item });
    } catch (err) {
        if (err instanceof AppError && err.statusCode === 403) await logPermissionRefusal(req.user!, senderGrant, req.originalUrl, 'resource');
        next(err);
    }
});

/** Anyone who answers chats sets the desk's hours, as in v1; a customer never does. */
const requireDeskStaff = async (req: Request) => {
    // From the database, as the service does: the token's role predates the support_agent role.
    if (!await new SupportRepository().canAnswerSupport(req.user!.sub)) {
        throw new AppError(403, 'Only support staff can change Support Hours.', 'FORBIDDEN');
    }
};

router.get('/hours', async (req: Request, res: Response, next: NextFunction) => {
    try {
        await requireDeskStaff(req);
        return res.json({ success: true, data: { hours: await getSupportHours() } });
    } catch (err) { next(err); }
});

/**
 * Replace the schedule. A whole week rather than a patch: a partial update invites the state
 * where half of it is what you meant and half is what was there, with no way to tell.
 */
router.put('/hours', async (req: Request, res: Response, next: NextFunction) => {
    try {
        await requireDeskStaff(req);
        const result = await saveSupportHours((req.body as { hours?: unknown } | undefined)?.hours);
        // The message names the day and the problem, so the form can show it in place.
        if (!result.ok) throw new AppError(400, result.error, 'VALIDATION_ERROR');
        return res.json({ success: true, data: { hours: result.hours } });
    } catch (err) { next(err); }
});

/** A queue. `unassigned` is the one ordered by urgency; the rest by what happened last. */
router.get('/conversations', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { filter } = z.object({
            filter: z.enum(['unassigned', 'mine', 'assigned', 'resolved']).default('unassigned'),
        }).parse(req.query);
        const data = await svc.listInbox(actorOf(req), filter, readBrand(req.query.brand));
        return res.json({ success: true, data });
    } catch (err) { next(err); }
});

/**
 * The Agent's live stream.
 *
 * Every conversation, not one: an Agent watches a queue rather than a chat, and a new message
 * in a chat they are not looking at is exactly the thing they need to be told about. Each event
 * names an id and the inbox refetches — including assignment events, because who holds a chat
 * is half of what the inbox shows.
 */
router.get('/stream', async (req: Request, res: Response, next: NextFunction) => {
    try {
        // The same gate as reading a queue: only someone who can answer may watch them all.
        await svc.listInbox(actorOf(req), 'unassigned');
        await openEventStream(res, { conversationId: null });
    } catch (err) { next(err); }
});

router.get('/conversations/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const data = await svc.getForAgent(actorOf(req), id, readBrand(req.query.brand));
        return res.json({ success: true, data });
    } catch (err) { next(err); }
});

router.post('/conversations/:id/messages/:messageId/translation', async (req, res, next) => {
    try {
        const { id, messageId } = z.object({ id: z.string().uuid(), messageId: z.string().uuid() }).parse(req.params);
        await svc.retryCustomerTranslation(actorOf(req), id, messageId);
        res.status(200).json({ success: true });
    } catch (err) { next(err); }
});

/** An Agent's own attachment — a receipt, a voucher, a form for the customer to sign. */
router.post('/conversations/:id/attachments', upload.single('file'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (!attachmentsConfigured()) {
            throw new AppError(503, 'Attachments are not available right now.', 'SUPPORT_ATTACHMENTS_OFF');
        }
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const file = (req as Request & { file?: { buffer: Buffer; originalname: string } }).file;
        if (!file) throw new AppError(400, 'No file was sent.', 'VALIDATION_ERROR');

        const stored = await svc.uploadAttachment({
            actor: actorOf(req), conversationId: id,
            fileName: file.originalname, bytes: file.buffer, as: 'agent',
        });
        return res.status(201).json({ success: true, data: stored });
    } catch (err) { next(err); }
});

/** The same per-request check as the customer's route, reaching the same service. */
router.get('/attachments/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        await sendAttachment(res, await svc.readableAttachment(actorOf(req), id));
    } catch (err) { next(err); }
});

router.post('/conversations/:id/messages', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id }   = z.object({ id: z.string().uuid() }).parse(req.params);
        const { body, attachmentIds } = z.object({
            body:          z.string().min(1).max(4000),
            attachmentIds: z.array(z.string().uuid()).max(5).optional(),
        }).parse(req.body ?? {});
        const message = await svc.agentReply(actorOf(req), id, body, attachmentIds ?? []);
        void logAdminAction({
            action: 'support_reply', adminId: req.user!.sub, adminEmail: req.user!.email,
            actorRole: req.user!.role, targetId: id,
        });
        return res.status(201).json({ success: true, data: message });
    } catch (err) { next(err); }
});

/** Give a chat to a named colleague. */
router.post('/conversations/:id/assign', requirePermission('support.conversations.assign'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id }        = z.object({ id: z.string().uuid() }).parse(req.params);
        const { toAdminId } = z.object({ toAdminId: z.string().uuid() }).parse(req.body ?? {});
        const result = await svc.assign(actorOf(req), id, toAdminId);
        void logAdminAction({
            action: 'support_conversation_assigned', adminId: req.user!.sub, adminEmail: req.user!.email,
            actorRole: req.user!.role, targetId: id, newValue: { assignedTo: toAdminId },
        });
        return res.json({ success: true, data: result });
    } catch (err) { next(err); }
});

/**
 * Hand a chat back to the queue.
 *
 * There is deliberately no "assign to a colleague" here. An Agent returns a chat and a Support Manager
 * gives it out again; letting an Agent name the next holder would be an Agent assigning.
 */
router.post('/conversations/:id/return', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        await svc.returnToQueue(actorOf(req), id);
        void logAdminAction({
            action: 'support_conversation_returned', adminId: req.user!.sub, adminEmail: req.user!.email,
            actorRole: req.user!.role, targetId: id,
        });
        return res.json({ success: true });
    } catch (err) { next(err); }
});

router.post('/conversations/:id/resolve', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        await svc.resolve(actorOf(req), id);
        void logAdminAction({
            action: 'support_conversation_resolved', adminId: req.user!.sub, adminEmail: req.user!.email,
            actorRole: req.user!.role, targetId: id,
        });
        return res.json({ success: true });
    } catch (err) { next(err); }
});

// ── Assignment: who to give a chat to, how many are waiting, how urgent ─────────

/** The roster shares the assignment permission. */
router.get('/agents', requirePermission('support.conversations.assign'), async (req: Request, res: Response, next: NextFunction) => {
    try {
        return res.json({ success: true, data: await svc.assignableAgents(actorOf(req)) });
    } catch (err) { next(err); }
});

/** Two integers for the sidebar badge, which renders on every admin page and polls. */
router.get('/counts', async (req: Request, res: Response, next: NextFunction) => {
    try {
        return res.json({ success: true, data: await svc.counts(actorOf(req), readBrand(req.query.brand)) });
    } catch (err) { next(err); }
});

/**
 * Overrule computed Urgency, or restore it.
 *
 * `priority` must be *present* and may be `null`; `.nullable()` without `.optional()` is
 * what makes an absent field a validation error rather than a silent "restore". The two
 * mean different things to the queue, so the client has to say which it meant — see the
 * service.
 */
router.patch('/conversations/:id/priority', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id }       = z.object({ id: z.string().uuid() }).parse(req.params);
        const { priority } = z.object({ priority: z.string().nullable() }).parse(req.body ?? {});
        return res.json({ success: true, data: await svc.setPriority(actorOf(req), id, priority) });
    } catch (err) { next(err); }
});

// ── Linked Bookings ────────────────────────────────────────────────────────────

router.get('/conversations/:id/bookings', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        return res.json({ success: true, data: await svc.linkedBookings(actorOf(req), id, readBrand(req.query.brand)) });
    } catch (err) { next(err); }
});

/**
 * An Agent attaching a trip to a chat.
 *
 * No ownership check on the reference, unlike the customer's own route — investigating a
 * travelling companion's flight is the job. See the service.
 */
router.post('/conversations/:id/bookings', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const { bookingReference } = z.object({ bookingReference: z.string().min(1).max(64) }).parse(req.body ?? {});
        const data = await svc.linkBookingAsAgent(actorOf(req), id, bookingReference);
        return res.status(201).json({ success: true, data });
    } catch (err) { next(err); }
});

router.delete('/conversations/:id/bookings/:reference', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id, reference } = z.object({
            id: z.string().uuid(), reference: z.string().min(1).max(64),
        }).parse(req.params);
        return res.json({ success: true, data: await svc.unlinkBookingAsAgent(actorOf(req), id, reference) });
    } catch (err) { next(err); }
});

// ── Internal Notes ─────────────────────────────────────────────────────────────

router.get('/conversations/:id/notes', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        return res.json({ success: true, data: await svc.listNotes(actorOf(req), id) });
    } catch (err) { next(err); }
});

router.post('/conversations/:id/notes', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id }   = z.object({ id: z.string().uuid() }).parse(req.params);
        const { body } = z.object({ body: z.string().min(1).max(4000) }).parse(req.body ?? {});
        const data = await svc.addNote(actorOf(req), id, body);
        return res.status(201).json({ success: true, data });
    } catch (err) { next(err); }
});

/** Your own only, and a stranger's reads 404 rather than 403 — see the service. */
router.delete('/notes/:noteId', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { noteId } = z.object({ noteId: z.string().uuid() }).parse(req.params);
        return res.json({ success: true, data: await svc.deleteNote(actorOf(req), noteId) });
    } catch (err) { next(err); }
});

export default router;
