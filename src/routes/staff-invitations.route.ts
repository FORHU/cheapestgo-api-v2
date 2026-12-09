import { Router } from 'express';
import { StaffInvitationsController } from '@/controllers/staffInvitations.controller';
import { requireAuth, requirePermission } from '@/middleware/auth.middleware';
import { authRateLimit } from '@/middleware/rate-limit.middleware';

const controller = new StaffInvitationsController();

/**
 * Managing invitations — whoever may invite staff.
 *
 * `staff.invite`, not `requireRole('admin')`. The role check was always a stand-in for this
 * permission, named as such in #106 and carried by #105/#125 until the permission existed;
 * it does now, and #139 is where the stand-in comes out. The difference is not cosmetic: a
 * role gate says who someone *is*, and the console's whole premise is that what they may do
 * is decided by permission, so a support manager given `staff.invite` can invite without
 * being made an administrator of everything else.
 *
 * Applied to the three routes together rather than per route: listing and revoking
 * invitations are part of inviting, and splitting them would invent a distinction no screen
 * makes. `admin` already holds `staff.invite` (20261127000004_role_permissions.sql), so this
 * takes nothing away from anyone who has it today.
 *
 * Mounted at `/admin/staff/invitations`, before `/admin`, the way `/admin/golf` and
 * `/admin/support` already are — see routes/index.ts.
 */
export const staffInvitationsAdminRouter: Router = Router();
staffInvitationsAdminRouter.use(requireAuth, requirePermission('staff.invite'));
staffInvitationsAdminRouter.post('/',          controller.invite);
staffInvitationsAdminRouter.get('/',           controller.list);
staffInvitationsAdminRouter.post('/:id/revoke', controller.revoke);

/** Accepting one — no session exists yet, so this cannot sit behind `requireAuth`. */
export const staffInvitationsPublicRouter: Router = Router();
staffInvitationsPublicRouter.post('/accept-invitation', authRateLimit, controller.accept);
