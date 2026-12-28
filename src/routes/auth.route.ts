import { emitEvent } from '@/lib/observability/events';
import { Router, Request, Response, NextFunction } from 'express';
import { clampName } from '@/lib/users/names';
import { fromNoReply } from '@/lib/brand';
import { mailConfigured, sendMail } from '@/lib/email/mailer';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import { AuthController, setChallenge } from '@/controllers/auth.controller';
import { beginStaffMfa, countStaffAttempt } from '@/services/staffMfa.service';
import { sessionTokens } from '@/lib/auth/staffSessions';
import { isStaffRole } from '@/lib/auth/roles';
import { authRateLimit } from '@/middleware/rate-limit.middleware';
import { authenticate } from '@/middleware/auth.middleware';
import { AppError } from '@/middleware/error.middleware';
import { prisma } from '@/lib/prisma';
import { redis } from '@/lib/redis';
import { config } from '@/config';
import { BASE_COOKIE_OPTIONS, SESSION_COOKIE, SESSION_MAX_AGE_MS } from '@/lib/auth/cookie';
import { AuthRepository } from '@/repositories/auth.repository';
import { clearSessionCookies } from '@/lib/auth/cookie';
import { revokeSessions } from '@/lib/auth/sessionRevocation';
import { assertPasswordAcceptable } from '@/lib/auth/password';
import { markEmailVerified, secureGoogleSignIn } from '@/services/emailConfirmation.service';
import { originOfRequest, resolveCallbackOrigin, resolveReturnOrigin, safeReturnPath } from '@/lib/auth/returnOrigin';

const router: Router = Router();

/**
 * Where Google sends the browser back, quoted identically by both legs of the exchange.
 *
 * Google rejects the token exchange unless the authorize call and the token call name the
 * same redirect_uri, so this is one function rather than the same string written twice — v1
 * broke exactly this way when one of its two copies was edited.
 *
 * The router mounts at /api/v2, so the callback lives there too; building this without the
 * version prefix points Google at a path that 404s.
 *
 * The origin follows the request rather than being baked: the callback is where the session
 * cookie is set, and `__Host-` scopes it to that host alone, so a sign-in begun on the staff
 * host has to come back to the staff host, or the session lands somewhere the staff host
 * cannot read and `/admin` bounces to `/login` forever. `resolveCallbackOrigin` allowlists it.
 */
function googleRedirectUri(req: Request): string {
    return `${resolveCallbackOrigin(originOfRequest(req.headers))}/api/v2/auth/google/callback`;
}
const controller = new AuthController();
const authRepository = new AuthRepository();

// The phone app's sign-up, which makes the account at once with its address unconfirmed. Kept
// until the app moves to the three steps below; an account made here is confirmed later, and a
// Google sign-in to its address ends its password (emailConfirmation.service).
router.post('/register', authRateLimit, controller.register);
// Sign-up with an emailed code: start (code sent, no account yet), resend, confirm (account made).
router.post('/register/start',   authRateLimit, controller.startSignup);
router.post('/register/resend',  authRateLimit, controller.resendSignup);
router.post('/register/confirm', authRateLimit, controller.confirmSignup);
// A signed-in account confirming the address it already has.
router.post('/email/confirm/start', authenticate, authRateLimit, controller.startEmailConfirmation);
router.post('/email/confirm',       authenticate, authRateLimit, controller.confirmEmail);
router.post('/login',    authRateLimit, controller.login);
router.post('/mfa/enroll', authRateLimit, controller.enroll);
router.post('/mfa/verify', authRateLimit, controller.verify);
router.post('/logout',                  controller.logout);
router.post('/refresh',  authRateLimit, controller.refresh);
router.get('/me',        authenticate,  controller.me);

// Native Google sign-in. See mobile #45.
//
// The `/google` redirect below is for browsers: it keeps state in a cookie and ends in a
// redirect, neither of which a phone can follow. A native app completes the dance with
// Google itself and posts the ID token here. Rate limited with the rest of auth — it is an
// unauthenticated endpoint that reaches an external service and creates accounts.
router.post('/google/native', authRateLimit, controller.googleNative);

/**
 * POST /api/auth/request-reset
 *
 * Initiates a password reset flow. Creates a 1-hour token in password_reset_tokens
 * and sends an email through the configured transport. Always returns 200 to prevent email enumeration.
 */
router.post('/request-reset', authRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { email } = req.body;
        if (!email || typeof email !== 'string') {
            throw new AppError(400, 'Email required.', 'VALIDATION_ERROR');
        }

        // The shared lookup, not a lower-cased exact match: an account made with capitals
        // before sign-up normalised would otherwise never get its reset email.
        const user = await authRepository.findByEmail(email);

        // Always return success to prevent email enumeration
        if (!user) {
            return res.json({ success: true });
        }

        const token = randomBytes(32).toString('base64url');
        const token_hash = createHash('sha256').update(token).digest('hex');
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

        // Upsert: one token per user
        await prisma.password_reset_tokens.upsert({
            where:  { user_id: user.id },
            update: { token: '', token_hash, expires_at: expiresAt },
            create: { user_id: user.id, token: '', token_hash, expires_at: expiresAt },
        });

        // The link goes back to the site the reset was asked from. It used to be a literal
        // `https://cheapestgo.com` in production — v1's address — so a reset begun on v2
        // opened v1's reset page, and every link on that page led further into v1. The
        // browser's `Origin` names the site that made the call; `resolveReturnOrigin` only
        // honours it when it is one of ours, and otherwise answers `SITE_URL`, so a forged
        // header cannot put someone else's address in an email we send.
        const siteUrl = resolveReturnOrigin(req.get('origin'));
        const resetUrl = `${siteUrl}/auth/reset-password?token=${token}`;

        if (mailConfigured()) {
            const sent = await sendMail({
                // Named for the brand the recipient actually used, not a literal (v1,
                // C4). A password reset arriving from a company they have never heard of
                // is the one email most likely to be read as phishing and ignored, and
                // the sending domain must match the brand or SPF/DKIM alignment fails.
                from: fromNoReply(),
                to:   user.email,
                subject: 'Reset your password',
                html: `<p>Click <a href="${resetUrl}">here</a> to reset your password. This link expires in 1 hour.</p>`,
            });
            if (!sent.ok) console.error('[auth/request-reset] Email send failed:', sent.error);
        }

        return res.json({ success: true });
    } catch (err) {
        next(err);
    }
});

/**
 * PUT /api/auth/reset-password
 *
 * Consumes a reset token and sets a new password.
 * Token must exist and not be expired. Deletes the token after success.
 */
router.put('/reset-password', authRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { token, password } = req.body;

        if (typeof token !== 'string' || !token || token.length > 128 || !password) {
            throw new AppError(400, 'Token and password required.', 'VALIDATION_ERROR');
        }
        assertPasswordAcceptable(password);

        // The shared v1 writer stores a UUID in `token`; a newly issued link on
        // that service also supersedes any v2 digest left on the same row.
        const credential = { OR: [{ token }, { token: '', token_hash: createHash('sha256').update(token).digest('hex') }] };
        const resetToken = await prisma.password_reset_tokens.findFirst({
            where: { ...credential, expires_at: { gt: new Date() } },
        });

        if (!resetToken) {
            throw new AppError(400, 'Invalid or expired reset token.', 'TOKEN_INVALID');
        }

        const password_hash = await bcrypt.hash(password, 12);

        await prisma.$transaction(async tx => {
            const consumed = await tx.password_reset_tokens.deleteMany({
                where: { user_id: resetToken.user_id, ...credential, expires_at: { gt: new Date() } },
            });
            if (!consumed.count) throw new AppError(400, 'Invalid or expired reset token.', 'TOKEN_INVALID');
            await tx.users.update({ where: { id: resetToken.user_id }, data: { password_hash, updated_at: new Date() } });
        });

        // Whoever held this account's sessions — the person, a second device, someone who
        // had got in, which is often why a password is reset — is signed out, and this
        // browser's cookies go with them. The next sign-in needs the new password.
        await revokeSessions(resetToken.user_id);
        clearSessionCookies(res);
        // The reset link went to the account's address, so following it proves that address.
        await markEmailVerified(resetToken.user_id);

        return res.json({ success: true });
    } catch (err) {
        next(err);
    }
});

// ─── Google OAuth ────────────────────────────────────────────────────────────

// `lax`, not `strict`, and this is the door that needs it: the browser arrives here on a
// top-level navigation from Google, and a strict cookie set on that response is not sent
// on the hop that follows. The password door uses `strict`. See `lib/auth/cookie.ts`.
const COOKIE_OPTIONS = {
    ...BASE_COOKIE_OPTIONS,
    sameSite: 'lax' as const,
};

/**
 * GET /api/auth/google
 *
 * Redirects the user to Google's OAuth consent screen.
 * Generates a random state token, stores it in Redis with a 10-minute TTL,
 * and also sets it as an httpOnly cookie for the callback to verify.
 */
router.get('/google', async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (!config.GOOGLE_CLIENT_ID) {
            throw new AppError(500, 'Google OAuth is not configured', 'OAUTH_NOT_CONFIGURED');
        }

        const state = crypto.randomUUID();

        // Store state in Redis (10 min TTL) to survive cross-server redirects.
        //
        // The value is the origin this sign-in began on, not a placeholder `1`: the staff
        // host and the storefront are different origins, and the callback has to know which
        // one to hand the session back to. It is still validated against an allowlist when
        // it is read — Redis says what was asked for, not what is permitted.
        //
        // Best-effort, and that is the point. `lib/redis.ts` is configured to fail fast —
        // `enableOfflineQueue: false` with no retries — so an unreachable Redis rejects this
        // call instantly rather than blocking. Unhandled, that reached the error middleware
        // as a plain Error and every Google sign-in answered 500 while the rest of the API
        // was healthy, which is exactly what happened on v2 production. The cookies below
        // are what the callback actually verifies against; Redis is the cross-server spare.
        const startedOn = originOfRequest(req.headers) ?? '';
        await redis.set(`oauth:state:${state}`, startedOn || '1', 'EX', 600).catch(() => {});

        // Also cookie-store so the callback can find it on the same server
        res.cookie('oauth_state', state, { ...COOKIE_OPTIONS, maxAge: 600_000 });
        res.cookie('oauth_provider', 'google', { ...COOKIE_OPTIONS, maxAge: 600_000 });
        // The origin, carried the same way as the state it belongs to. Without this the
        // cookie path knows *that* a sign-in is legitimate but not *where* it began, so a
        // staff-host sign-in completing without Redis would land on the storefront — the
        // bug `resolveReturnOrigin` exists to prevent. Allowlisted on read, as the Redis
        // copy is: a Host header is a request, not a permission.
        if (startedOn) {
            res.cookie('oauth_origin', startedOn, { ...COOKIE_OPTIONS, maxAge: 600_000 });
        }

        // Where inside that origin to land. Carried the same way, and for the same reason, as
        // the origin above — but it answers a different question, and until it existed the
        // Google flow could only ever end at the site root.
        //
        // That is what broke partner sign-in: `/oauth/authorize` sends someone to /login with
        // a `returnTo`, the password form honours it, and clicking "Sign in with Google"
        // instead dropped them on the home page with the partner still waiting. The flow
        // looked like it had simply forgotten what it was doing, because it had.
        //
        // Sanitised on write *and* allowlisted-origin-prefixed on read: a cookie is something
        // the browser hands back, not something we established.
        const returnPath = safeReturnPath(typeof req.query.returnTo === 'string' ? req.query.returnTo : null);
        if (returnPath) {
            await redis.set(`oauth:return:${state}`, returnPath, 'EX', 600).catch(() => {});
            res.cookie('oauth_return_path', returnPath, { ...COOKIE_OPTIONS, maxAge: 600_000 });
        }


        const params = new URLSearchParams({
            client_id:     config.GOOGLE_CLIENT_ID,
            redirect_uri:  googleRedirectUri(req),
            response_type: 'code',
            scope:         'openid email profile',
            state,
            access_type:   'offline',
            prompt:        'select_account',
        });

        return res.redirect(
            `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
        );
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/v2/auth/google/callback?code=...&state=...
 *
 * Handles the redirect back from Google after the user grants consent.
 * - Verifies state against Redis (CSRF protection)
 * - Exchanges the one-time code for tokens
 * - Fetches the user's profile from Google
 * - Upserts the user in the DB
 * - Issues a JWT access_token cookie and redirects to SITE_URL
 */
router.get('/google/callback', async (req: Request, res: Response) => {
    const { code, state, error: oauthErr } = req.query as Record<string, string>;

    // The sign-in page on the host this sign-in was happening on, not a baked one: the
    // callback now runs on the staff host when the flow began there, and sending a staff
    // failure to the storefront leaves them on a site with no back office on it. Falls back
    // to SITE_URL exactly as before when the origin is not allowlisted.
    const failRedirect = (reason: string) =>
        res.redirect(`${resolveReturnOrigin(originOfRequest(req.headers))}/login?error=${reason}`);

    try {
        if (!config.GOOGLE_CLIENT_ID || !config.GOOGLE_CLIENT_SECRET) {
            return failRedirect('oauth_not_configured');
        }

        if (oauthErr) {
            console.error('[OAuth/google] Google returned error:', oauthErr);
            return failRedirect('oauth_denied');
        }

        if (!code || !state) {
            return failRedirect('oauth_missing_params');
        }

        // Verify state — check Redis first, fall back to cookie. Swallowing the Redis error
        // rather than letting it throw keeps a Redis outage from turning a valid sign-in
        // into `oauth_failed`: the cookie set on the way out is sufficient on its own.
        const redisKey = `oauth:state:${state}`;
        const redisOk  = await redis.get(redisKey).catch(() => null);
        const cookieState = req.cookies?.oauth_state;

        if (!redisOk && state !== cookieState) {
            console.error('[OAuth/google] State mismatch — possible CSRF');
            return failRedirect('oauth_state');
        }

        // Where this sign-in began, as recorded when the state was issued: Redis if it
        // answered, else the cookie written beside the state, else this request's own host.
        // The last is a genuine fallback rather than a guess — it is only reached when both
        // records are gone, and resolveReturnOrigin still allowlists whatever it is handed.
        const returnOrigin = resolveReturnOrigin(
            (redisOk && redisOk !== '1' ? redisOk : null)
            ?? req.cookies?.oauth_origin
            ?? originOfRequest(req.headers),
        );

        // Where inside that origin to land, recorded the same way and read with the same
        // precedence. Sanitised again on the way out: it has been through a Redis value and a
        // cookie since it was written, and neither is a place we control.
        const returnKey   = `oauth:return:${state}`;
        const redisReturn = await redis.get(returnKey).catch(() => null);
        const returnPath  = safeReturnPath(redisReturn ?? req.cookies?.oauth_return_path ?? null);

        // Consume the state so it can't be replayed. Each delete is guarded by its own read
        // having answered, the way the state delete below already was: there is nothing to
        // remove when Redis held nothing, and an unconditional call is one more thing that can
        // throw inside the handler whose catch turns everything into `oauth_failed`.
        if (redisOk) await redis.del(redisKey).catch(() => {});
        if (redisReturn) await redis.del(returnKey).catch(() => {});
        res.clearCookie('oauth_state', COOKIE_OPTIONS);
        res.clearCookie('oauth_provider', COOKIE_OPTIONS);
        res.clearCookie('oauth_origin', COOKIE_OPTIONS);
        res.clearCookie('oauth_return_path', COOKIE_OPTIONS);

        // Exchange authorization code for tokens
        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                code,
                client_id:     config.GOOGLE_CLIENT_ID,
                client_secret: config.GOOGLE_CLIENT_SECRET,
                redirect_uri:  googleRedirectUri(req),
                grant_type:    'authorization_code',
            }),
        });

        if (!tokenRes.ok) {
            emitEvent('ERROR', 'oauth.exchange_failed', { status: tokenRes.status });
            return failRedirect('oauth_failed');
        }

        const tokens = await tokenRes.json() as { access_token: string; id_token: string };

        // Fetch user profile from Google
        const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
            headers: { Authorization: `Bearer ${tokens.access_token}` },
        });

        if (!profileRes.ok) {
            console.error('[OAuth/google] Userinfo request failed:', profileRes.status);
            return failRedirect('oauth_failed');
        }

        const googleUser = await profileRes.json() as {
            id: string;
            email: string;
            given_name?: string;
            family_name?: string;
            picture?: string;
            verified_email?: boolean;
        };

        if (!googleUser.email) {
            return failRedirect('oauth_no_email');
        }

        // Upsert user in DB
        // The same account the app's Google sign-in reaches, found the way password sign-in
        // finds it — including one stored with capitals before addresses were normalised.
        const user = await authRepository.upsertFromGoogle({
            email:      googleUser.email,
            // Clamped, not refused: turning someone away from their own account over the
            // length of the name Google holds for them would be the wrong answer.
            first_name: clampName(googleUser.given_name),
            last_name:  clampName(googleUser.family_name),
            avatar_url: googleUser.picture ?? null,
        });

        // Password sign-in refuses a suspended account; this door must too, or "Sign in with
        // Google" is a way back in for anyone who has been suspended.
        if (user.banned_at) return failRedirect('account_banned');

        // An address nobody had proved: Google has just proved it, so whatever was set on the
        // account without proof — a password, its sessions — ends here (emailConfirmation.service).
        try {
            const secured = await secureGoogleSignIn(user, googleUser.verified_email === true);
            // What the account now holds, for the staff challenge that compares it.
            if (secured.passwordCleared) user.password_hash = null;
        } catch (err) {
            if (err instanceof AppError && err.code === 'EMAIL_UNVERIFIED') return failRedirect('oauth_unverified_email');
            throw err;
        }

        if (isStaffRole(user.role)) {
            if (googleUser.verified_email !== true) return failRedirect('oauth_unverified_email');
            await countStaffAttempt(user);
            const challenge = await beginStaffMfa(user);
            setChallenge(res, challenge);
            return res.redirect(`${returnOrigin}/login?mfa=${challenge.step}`);
        }

        const { accessToken } = sessionTokens(user);
        res.clearCookie('refresh_token', COOKIE_OPTIONS);
        res.cookie(SESSION_COOKIE, accessToken, {
            ...COOKIE_OPTIONS,
            maxAge: SESSION_MAX_AGE_MS,
        });

        // `returnPath` is '' for an ordinary sign-in, which is the origin's root — exactly
        // where this went before it could carry a path.
        return res.redirect(`${returnOrigin}${returnPath}`);
    } catch (err: any) {
        console.error('[OAuth/google] Callback error:', err.message);
        return failRedirect('oauth_failed');
    }
});

export default router;
