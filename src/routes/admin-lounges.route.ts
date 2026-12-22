import { Router } from 'express';
import { requireAuth, requirePermission } from '@/middleware/auth.middleware';
import { KEEP_MS, recentFetches } from '@/lib/lounges/fetchLog';
import { loungeProviderState } from '@/lib/lounges/provider';

/**
 * The back office's lounge log (app-v2 /admin/loungepair): every fetch from the lounge provider in
 * the last 15 minutes (lib/lounges/fetchLog.ts) and the provider's state. Read-only. Guards itself, so
 * it is mounted above `/admin` (routes/index.ts, admin.mount.order.test.ts). `suppliers.view`, the
 * permission the supplier pages already use: no new permission, no migration.
 */
const router: Router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.use(requireAuth, requirePermission('suppliers.view'));

router.get('/log', async (_req, res, next) => {
    try {
        const fetches = await recentFetches();
        res.json({
            provider: loungeProviderState(),
            available: fetches !== null,
            keptMinutes: KEEP_MS / 60_000,
            fetches: fetches ?? [],
        });
    } catch (err) {
        next(err);
    }
});

export default router;
