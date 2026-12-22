import { Router } from 'express';
import { requireAuth, requirePermission } from '@/middleware/auth.middleware';
import { adminOperations as ops } from '@/controllers/adminOperations.controller';

const router = Router();
router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
});
router.use(requireAuth);
router.get('/reviews', requirePermission('suppliers.view'), ops.reviews);
router.get('/suppliers', requirePermission('suppliers.view'), ops.suppliers);
router.get('/travelgatex', requirePermission('suppliers.manage'), ops.travelgatex);
router.get('/duffel', requirePermission('suppliers.manage'), ops.duffel);
router.get('/mobile', requirePermission('system_settings.manage'), ops.mobile);
router.get('/communication', requirePermission('system_settings.manage'), ops.communication);
router.get('/crons', requirePermission('system_settings.manage'), ops.crons);
router.get('/settings', requirePermission('system_settings.manage'), ops.settings);
export default router;
