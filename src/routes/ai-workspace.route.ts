import { Router, type RequestHandler } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '@/config';
import { previewReply, previewTurn } from '@/services/aiPreview.service';
import { requireAuth, requireRole, requirePermission } from '@/middleware/auth.middleware';
import { adminRules, personaId, recordUsage, routingInput, routingRules, saveRouting, usageFilters, usageInput, usageReport } from '@/services/aiWorkspace.service';

const noStore: RequestHandler = (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); };
const serviceKey: RequestHandler = (req, res, next) => {
    const expected = config.CHAT_WONDER_API_KEY;
    const supplied = req.get('x-api-key');
    const digest = (value: string) => createHash('sha256').update(value).digest();
    if (!expected || !supplied || !timingSafeEqual(digest(expected), digest(supplied))) {
        res.status(401).json({ error: 'UNAUTHORIZED' });
        return;
    }
    next();
};

export const internalAi: Router = Router();
internalAi.get('/persona-routing', noStore, serviceKey, async (_req, res, next) => {
    try { res.json({ items: await routingRules() }); } catch (err) { next(err); }
});
internalAi.post('/llm-usage', serviceKey, async (req, res, next) => {
    try {
        const result = await recordUsage(usageInput.parse(req.body));
        res.status(result.recorded ? 201 : 200).json(result);
    } catch (err) { next(err); }
});

export const adminAi: Router = Router();
// Per-route middleware keeps sibling /admin routes available to their own staff roles.
const admin = [noStore, requireAuth, requireRole('admin', 'super_admin'), requirePermission('system_settings.manage')];
adminAi.get('/persona-routing', ...admin, async (_req, res, next) => {
    try { res.json(await adminRules()); } catch (err) { next(err); }
});
adminAi.patch('/persona-routing/:persona', ...admin, async (req, res, next) => {
    try {
        const actor = req.user!;
        res.json(await saveRouting(personaId.parse(req.params.persona), routingInput.parse(req.body), {
            action: 'persona_routing.updated', adminId: actor.sub, adminEmail: actor.email, actorRole: actor.role,
            ip: req.ip, userAgent: req.get('user-agent'),
        }));
    } catch (err) { next(err); }
});
adminAi.post('/ai-preview', ...admin, async (req, res, next) => {
    try { res.json(await previewReply(req.user!.sub, previewTurn.parse(req.body))); } catch (err) { next(err); }
});
adminAi.get('/ai-usage', ...admin, async (req, res, next) => {
    try { res.json(await usageReport(usageFilters.parse(req.query))); } catch (err) { next(err); }
});
