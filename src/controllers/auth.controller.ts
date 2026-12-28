import { Request, Response, NextFunction } from 'express';
import { closeSession } from '@/services/shopro.service';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '@/config';
import { AuthService } from '@/services/auth.service';
import {
    BASE_COOKIE_OPTIONS, SESSION_COOKIE, SESSION_MAX_AGE_MS, readSessionToken, clearSessionCookies,
} from '@/lib/auth/cookie';
import { logAdminAction } from '@/lib/admin/audit';
import type { JwtPayload } from '@/types';
import { isStaffRole } from '@/lib/auth/roles';
import { prisma } from '@/lib/prisma';
import { completeStaffMfa, MFA_WINDOW_MS, prepareAuthenticator } from '@/services/staffMfa.service';
import {
    confirmAddress, confirmSignup, resendSignup, startConfirmation, startSignup,
} from '@/services/emailConfirmation.service';
import { sessionTokens } from '@/lib/auth/staffSessions';
import { publicEmail } from '@/lib/users/accountEmail';

// Normalised here, at the boundary, and again where it is stored and looked up
// (`normaliseEmail`): the address is the account's identity, and `Ana@Example.com` and
// `ana@example.com` must be the same person. Trim first, so a pasted trailing space is not
// what makes an address invalid.
const email = z.string().trim().toLowerCase().email();

const registerSchema = z.object({
    email,
    // The rule itself is `assertPasswordAcceptable`, run by the service: one place for it.
    password:   z.string(),
    first_name: z.string().optional(),
    last_name:  z.string().optional(),
});

const startSignupSchema = registerSchema.extend({ locale: z.string().max(10).optional() });
const pendingSchema = z.object({ pendingToken: z.string().min(1).max(128) });
const codeSchema = z.string().trim().regex(/^\d{6}$/);

const loginSchema = z.object({
    email,
    password: z.string().min(1),
});

// `sameSite` is this door's own: password sign-in has no cross-site step to survive, so it
// takes the stricter value. The Google callback sets `lax` for the opposite reason. Name,
// `secure`, `path` and the ban on `domain` come from the shared module.
const COOKIE_OPTIONS = {
    ...BASE_COOKIE_OPTIONS,
    sameSite: 'strict' as const,
};

const MFA_COOKIE = config.NODE_ENV === 'production' ? '__Host-staff_mfa' : 'staff_mfa';
type Challenge = { token: string; step: 'enroll' | 'verify' };
export function setChallenge(res: Response, challenge: Challenge) {
    res.set('Cache-Control', 'no-store');
    clearSessionCookies(res);
    res.cookie(MFA_COOKIE, challenge.token, { ...COOKIE_OPTIONS, maxAge: MFA_WINDOW_MS });
}

function finishSignIn(res: Response, result: { user: unknown; accessToken: string; refreshToken: string } | { mfa: Challenge }) {
    if ('mfa' in result) {
        setChallenge(res, result.mfa);
        return res.status(202).json({ mfaRequired: true, step: result.mfa.step });
    }
    res.cookie(SESSION_COOKIE, result.accessToken, { ...COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE_MS });
    res.cookie('refresh_token', result.refreshToken, { ...COOKIE_OPTIONS, maxAge: 604800_000 });
    return res.json({ user: result.user });
}

export class AuthController {
    private service = new AuthService();

    register = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const data = registerSchema.parse(req.body);
            const result = await this.service.register(data);
            res.cookie(SESSION_COOKIE, result.accessToken, { ...COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE_MS });
            res.cookie('refresh_token', result.refreshToken, { ...COOKIE_OPTIONS, maxAge: 604800_000 });
            res.status(201).json({ user: result.user });
        } catch (err) { next(err); }
    };

    /** Sign-up, step one: a code is emailed, and the browser gets the token that finishes it. */
    startSignup = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const data = startSignupSchema.parse(req.body);
            const started = await startSignup(data);
            res.set('Cache-Control', 'no-store').status(202).json(started);
        } catch (err) { next(err); }
    };

    resendSignup = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { pendingToken } = pendingSchema.parse(req.body);
            res.set('Cache-Control', 'no-store').json(await resendSignup(pendingToken));
        } catch (err) { next(err); }
    };

    /** Sign-up, step two: the code. The account is made and signed in, answered as `register` was. */
    confirmSignup = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { pendingToken, code } = pendingSchema.extend({ code: codeSchema }).parse(req.body);
            const user = await confirmSignup(pendingToken, code);
            const { accessToken, refreshToken } = sessionTokens(user);
            const { password_hash: _hash, ...safe } = user;
            res.cookie(SESSION_COOKIE, accessToken, { ...COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE_MS });
            res.cookie('refresh_token', refreshToken, { ...COOKIE_OPTIONS, maxAge: 604800_000 });
            res.status(201).json({ user: { ...safe, email: publicEmail(safe.email) } });
        } catch (err) { next(err); }
    };

    startEmailConfirmation = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { locale } = z.object({ locale: z.string().max(10).optional() }).parse(req.body ?? {});
            res.set('Cache-Control', 'no-store').json(await startConfirmation(req.user!.sub, locale));
        } catch (err) { next(err); }
    };

    confirmEmail = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { code } = z.object({ code: codeSchema }).parse(req.body);
            await confirmAddress(req.user!.sub, code);
            res.json({ emailVerified: true });
        } catch (err) { next(err); }
    };

    login = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const data = loginSchema.parse(req.body);
            const result = await this.service.login(data.email, data.password);
            finishSignIn(res, result);
        } catch (err) { next(err); }
    };

    /**
     * Native Google sign-in. See mobile #45.
     *
     * Answers exactly as `login` does — the same two cookies, the same `{ user }` body — so a
     * client has one shape to read whichever way somebody signed in.
     */
    googleNative = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { idToken } = z.object({ idToken: z.string().min(1) }).parse(req.body ?? {});
            const result = await this.service.signInWithGoogle(idToken);
            finishSignIn(res, result);
        } catch (err) { next(err); }
    };

    enroll = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { code } = z.object({ code: z.string().regex(/^\d{8}$/) }).parse(req.body);
            res.set('Cache-Control', 'no-store');
            res.json(await prepareAuthenticator(req.cookies?.[MFA_COOKIE] ?? '', code));
        } catch (err) { next(err); }
    };

    verify = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
            const result = await completeStaffMfa(req.cookies?.[MFA_COOKIE] ?? '', code, req.get('user-agent'));
            res.set('Cache-Control', 'no-store').clearCookie(MFA_COOKIE, COOKIE_OPTIONS);
            finishSignIn(res, result);
        } catch (err) { next(err); }
    };

    logout = async (req: Request, res: Response, next: NextFunction) => {
        try {
            // An expired access cookie can still have a live refresh cookie beside it.
            const ended = new Set<string>();
            for (const [token, secret] of [[readSessionToken(req), config.JWT_SECRET], [req.cookies?.refresh_token, config.JWT_REFRESH_SECRET]]) {
                if (!token) continue;
                let payload: JwtPayload;
                try {
                    payload = jwt.verify(token, secret) as JwtPayload;
                } catch { continue; }
                // Signing out of AirangGo forgets the SHOPRO refresh token the session held, so
                // nothing here can renew it. SHOPRO's own session is SHOPRO's to end.
                if (payload.sso) await closeSession(payload.sso);
                if (!isStaffRole(payload.role)) continue;
                const id = payload.sid ?? payload.sub;
                if (ended.has(id)) continue;
                if (payload.sid) await prisma.staff_sessions.deleteMany({ where: { id: payload.sid, user_id: payload.sub } });
                ended.add(id);
                void logAdminAction({ action: 'logout', adminId: payload.sub, adminEmail: payload.email, actorRole: payload.role });
            }

            // Both names: a session issued before the rename is still in the browser under
            // the old one, and clearing only the new one would leave someone signed in
            // after they asked to be signed out.
            clearSessionCookies(res);
            res.clearCookie(MFA_COOKIE, COOKIE_OPTIONS);
            res.json({ success: true });
        } catch (err) { next(err); }
    };

    refresh = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const token = req.cookies?.refresh_token;
            const result = await this.service.refresh(token);
            res.cookie(SESSION_COOKIE, result.accessToken, { ...COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE_MS });
            res.json({ success: true });
        } catch (err) { next(err); }
    };

    me = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const user = await this.service.getUser(req.user!.sub);
            res.json({ user });
        } catch (err) { next(err); }
    };
}
