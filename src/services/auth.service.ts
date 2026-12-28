import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from '@/config';
import { AppError } from '@/middleware/error.middleware';
import { AuthRepository } from '@/repositories/auth.repository';
import { JwtPayload } from '@/types';
import { checkName, clampName } from '@/lib/users/names';
import { verifyGoogleIdToken } from '@/lib/auth/googleIdToken';
import { isRevoked } from '@/lib/auth/sessionRevocation';
import { assertPasswordAcceptable } from '@/lib/auth/password';
import { permissionsForRole } from '@/lib/auth/permissions';
import { logger } from '@/lib/logger';
import { logAdminAction } from '@/lib/admin/audit';
import { isStaffRole } from '@/lib/auth/roles';
import { sessionIsActive, sessionTokens } from '@/lib/auth/staffSessions';
import { beginStaffMfa, countStaffAttempt } from './staffMfa.service';
import { publicEmail } from '@/lib/users/accountEmail';
import { secureGoogleSignIn } from './emailConfirmation.service';

export class AuthService {
    private repo = new AuthRepository();

    async register(data: { email: string; password: string; first_name?: string; last_name?: string }) {
        // First, ahead of the email lookup: a weak password is refused the same whether or not
        // the address is taken, so the answer does not say which addresses have accounts.
        assertPasswordAcceptable(data.password);
        const existing = await this.repo.findByEmail(data.email);
        if (existing) throw new AppError(409, 'Email already in use', 'EMAIL_TAKEN');

        // Names are capped at the door, not only in the form. v1 learned this the expensive
        // way: a profile reached the database with a 13,708-character first name (QA BG-9),
        // and a name that long renders as a wall of text everywhere the account appears.
        const names: { first_name?: string; last_name?: string } = {};
        for (const [key, label, value] of [
            ['first_name', 'First name', data.first_name],
            ['last_name',  'Last name',  data.last_name],
        ] as const) {
            if (value === undefined) continue;
            const checked = checkName(value, label);
            if (!checked.ok) throw new AppError(400, checked.error!, 'VALIDATION_ERROR');
            names[key] = checked.value;
        }

        const password_hash = await bcrypt.hash(data.password, 12);
        const user = await this.repo.create({ email: data.email, password_hash, ...names });
        return { user: this.sanitize(user), ...sessionTokens(user) };
    }

    async login(email: string, password: string) {
        const user = await this.repo.findByEmail(email);
        // Not logged when there's no account at all: that's indistinguishable from a typo, and
        // logging every unknown address is a way for an outsider to fill the staff audit log
        // with noise. Once an account is found, its role is what decides whether this matters.
        if (!user) throw new AppError(401, 'Invalid credentials', 'INVALID_CREDENTIALS');
        if (isStaffRole(user.role)) await countStaffAttempt(user);

        const valid = user.password_hash && await bcrypt.compare(password, user.password_hash);
        if (!valid) {
            if (isStaffRole(user.role)) {
                void logAdminAction({
                    action: 'login_failed', adminId: user.id, adminEmail: user.email,
                    actorRole: user.role, reason: 'wrong password',
                });
            }
            throw new AppError(401, 'Invalid credentials', 'INVALID_CREDENTIALS');
        }

        if (user.banned_at) {
            if (isStaffRole(user.role)) {
                void logAdminAction({
                    action: 'login_failed', adminId: user.id, adminEmail: user.email,
                    actorRole: user.role, reason: 'account suspended',
                });
            }
            throw new AppError(403, 'Account suspended', 'ACCOUNT_BANNED');
        }

        if (isStaffRole(user.role)) return { mfa: await beginStaffMfa(user) };
        return { user: this.sanitize(user), ...sessionTokens(user) };
    }

    /**
     * Signing in from a native app with a Google ID token. See mobile #45.
     *
     * The same account the browser flow would reach, by design: matched on the verified
     * email, upserted the same way, and handed the same tokens `login` returns — so a
     * traveller who signed up on the web and signs in on the phone is one person, and the
     * client needs no second code path for the answer.
     *
     * No password is set or required. An account created this way has `password_hash` null
     * and cannot sign in with a password until it sets one, which is what the web does too.
     */
    async signInWithGoogle(idToken: string) {
        const identity = await verifyGoogleIdToken(idToken);

        const user = await this.repo.upsertFromGoogle({
            email: identity.email,
            first_name: clampName(identity.givenName),
            last_name: clampName(identity.familyName),
            avatar_url: identity.picture,
        });

        // Checked after the upsert, as `login` checks it after finding the user: a suspended
        // account is refused whichever door it comes to.
        if (user.banned_at) throw new AppError(403, 'Account suspended', 'ACCOUNT_BANNED');

        // `verifyGoogleIdToken` refuses an address Google has not verified, so this one is proved.
        const secured = await secureGoogleSignIn(user, true);
        // What the account now holds, for the staff challenge that compares it.
        if (secured.passwordCleared) user.password_hash = null;

        if (isStaffRole(user.role)) {
            await countStaffAttempt(user);
            return { mfa: await beginStaffMfa(user) };
        }
        return { user: this.sanitize(user), ...sessionTokens(user) };
    }

    async refresh(token: string) {
        if (!token) throw new AppError(401, 'No refresh token', 'AUTH_REQUIRED');
        try {
            const payload = jwt.verify(token, config.JWT_REFRESH_SECRET) as JwtPayload;
            // Without this a revoked session renews itself: the refresh token outlives the
            // access token by days, and would mint a fresh one after the password changed.
            if (await isRevoked(payload)) throw new AppError(401, 'Invalid refresh token', 'AUTH_INVALID');
            const user = await this.repo.findById(payload.sub);
            if (!user) throw new AppError(401, 'User not found', 'AUTH_INVALID');
            // The account row, not the revocation marker, is what says "suspended" — so this
            // holds when Redis is down and for accounts suspended before the marker existed.
            // Refused as an invalid token rather than ACCOUNT_BANNED, so the client signs out
            // exactly as it does for an expired session.
            if (user.banned_at) throw new AppError(401, 'Invalid refresh token', 'AUTH_INVALID');
            if (isStaffRole(user.role) || payload.sid || isStaffRole(payload.role)) {
                if (user.role !== payload.role || !await sessionIsActive(payload)) {
                    throw new AppError(401, 'Invalid refresh token', 'AUTH_INVALID');
                }
            }
            // A SHOPRO session renews only as a SHOPRO session, and only while SHOPRO agrees. Dropping
            // the claim here would hand out a plain session that never asks SHOPRO again.
            if (payload.sso && !await sessionIsActive(payload)) {
                throw new AppError(401, 'Invalid refresh token', 'AUTH_INVALID');
            }
            return sessionTokens(user, payload.sid, { sso: payload.sso });
        } catch {
            throw new AppError(401, 'Invalid refresh token', 'AUTH_INVALID');
        }
    }

    /**
     * `/auth/me` (#107). `permissions` is read the same way the role above it is — fresh from
     * the database on every call, never cached in the token — so granting or revoking one
     * reaches a console on its very next request, not its next sign-in.
     *
     * If that read fails the field is **omitted**, not sent empty and not raised, because those
     * are three different answers:
     *
     * - `[]` says "this role holds nothing", which locks a staff member out of every screen.
     * - Raising fails `/auth/me` itself — the session check behind every storefront page load —
     *   so a missing *staff* grants table would sign out every *customer*. Identity does not
     *   depend on permissions and must not start to.
     * - Absent says "no list available", which is the one case the console's fallback map is
     *   there for: `resolvePermissions` reads the API's list when there is one and falls back
     *   when there is not.
     *
     * The window this covers is deployment, not catastrophe: code reaches a box before
     * `dbmate up` runs there, so `role_permissions` can be briefly absent on a healthy system.
     */
    async getUser(id: string) {
        const user = await this.repo.findById(id);
        if (!user) throw new AppError(404, 'User not found', 'NOT_FOUND');
        return { ...this.sanitize(user), ...await this.grantsOf(user.role) };
    }

    /** `{ permissions }` when the grants can be read, `{}` when they cannot — see `getUser`. */
    private async grantsOf(role: string): Promise<{ permissions?: string[] }> {
        try {
            return { permissions: [...await permissionsForRole(role)] };
        } catch (err) {
            logger.error('[auth/me] could not read role_permissions; sending no permission list', {
                role, message: err instanceof Error ? err.message : String(err),
            });
            return {};
        }
    }

    private sanitize(user: any) {
        const { password_hash: _passwordHash, ...safe } = user;
        // An account with no email holds a reserved placeholder; its owner sees no address.
        return { ...safe, email: publicEmail(safe.email) };
    }
}
