import { Router } from 'express';
import { requireAuth } from '@/middleware/auth.middleware';
import { usersController } from '@/controllers/users.controller';
import { authRateLimit } from '@/middleware/rate-limit.middleware';

/**
 * The account holder's own account: preferences, password, name.
 *
 * Routing only. The rules moved into UsersService and the writes into UsersRepository when C4
 * was ported (Layer Contract, docs/port-status.md) — this file previously held the validation
 * and four raw Prisma calls, which is how a name-length rule could exist in v1's form, v1's
 * route and nowhere here.
 */
const router: Router = Router();

// Every route below acts on the caller's own account, so all of them need a verified caller.
router.use(requireAuth);

router.get('/preferences', usersController.getPreferences);
router.patch('/preferences', usersController.savePreferences);
router.patch('/password', usersController.changePassword);
router.patch('/profile', usersController.updateProfile);

// Birth date, phone and nationality: the account holder's own travel details, which mobile
// onboarding fills in and a later booking then does not have to ask for again. See mobile #62.
router.get('/details', usersController.getDetails);
router.patch('/details', usersController.updateDetails);

// The account holder deletes their own account. Rate limited as sign-in is: it checks a password.
router.delete('/me', authRateLimit, usersController.deleteAccount);

export default router;
