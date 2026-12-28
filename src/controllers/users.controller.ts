import { Request, Response, NextFunction } from 'express';
import { usersService, UsersService } from '@/services/users.service';
import { clearSessionCookies } from '@/lib/auth/cookie';
import { revokeSessions } from '@/lib/auth/sessionRevocation';
import { recordOAuthEvent } from '@/lib/auth/oauthClients';
import { closeSession, closeUserSessions } from '@/services/shopro.service';
import { deliverDue } from '@/services/partnerEvents.service';

/**
 * The account holder acting on their own account. Every handler here reads the caller from the
 * verified token — never from the body — so one account can never edit another.
 */
export class UsersController {
    private service: UsersService = usersService;

    getPreferences = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const preferences = await this.service.getPreferences(req.user!.sub);
            res.json({ preferences });
        } catch (err) { next(err); }
    };

    savePreferences = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const preferences = await this.service.savePreferences(req.user!.sub, req.body);
            res.json({ preferences });
        } catch (err) { next(err); }
    };

    changePassword = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { currentPassword, newPassword } = req.body as {
                currentPassword?: string;
                newPassword?: string;
            };
            await this.service.changePassword(req.user!.sub, currentPassword, newPassword);
            // The new password ends every session, this one included: the client signs in
            // again with it. `signedOut` says so, so a client does not have to infer it
            // from the next request failing.
            await revokeSessions(req.user!.sub);
            clearSessionCookies(res);
            res.json({ success: true, signedOut: true });
        } catch (err) { next(err); }
    };

    getDetails = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const details = await this.service.getDetails(req.user!.sub);
            res.json({ details });
        } catch (err) { next(err); }
    };

    updateDetails = async (req: Request, res: Response, next: NextFunction) => {
        try {
            // Both spellings accepted on the way in, as the auth routes do: the mobile client
            // sends camelCase and the rest of this API answers in snake_case, and rejecting a
            // traveller's details over which one they picked helps nobody.
            const body = (req.body ?? {}) as Record<string, unknown>;
            const pick = (camel: string, snake: string) =>
                (body[camel] ?? body[snake]) as string | undefined;

            const details = await this.service.updateDetails(req.user!.sub, {
                birthDate:   pick('birthDate', 'birth_date'),
                phone:       pick('phone', 'phone'),
                nationality: pick('nationality', 'nationality'),
            });
            res.json({ success: true, details });
        } catch (err) { next(err); }
    };

    updateProfile = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { firstName, lastName } = req.body as { firstName?: string; lastName?: string };
            const user = await this.service.updateProfile(req.user!.sub, firstName, lastName);
            res.json({ success: true, user });
        } catch (err) { next(err); }
    };

    /**
     * DELETE /users/me. Personal data goes, booking and payment records stay (UsersRepository),
     * and every session ends: our JWTs, and any SHOPRO session with the refresh token it holds,
     * as a SHOPRO withdrawal event does. The SHOPRO link is removed with the data, so a later
     * SHOPRO sign-in by the same person starts as a new visitor.
     */
    deleteAccount = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const userId = req.user!.sub;
            const body = (req.body ?? {}) as { confirm?: unknown; password?: unknown };
            await this.service.deleteAccount(userId, { confirm: body.confirm, password: body.password });

            await revokeSessions(userId, { includeThisSecond: true });
            await closeSession(req.user!.sso);
            await closeUserSessions(userId);
            clearSessionCookies(res);
            await recordOAuthEvent({ event: 'account_deleted', userId, ip: req.ip ?? null });
            res.json({ success: true, deleted: true });
            // Partners hear straight away where they can; the cron retries the rest.
            void deliverDue(10).catch(err => console.error('[partner-events] immediate delivery failed:', err));
        } catch (err) { next(err); }
    };
}

export const usersController = new UsersController();
