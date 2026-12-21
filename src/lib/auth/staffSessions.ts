import jwt from 'jsonwebtoken';
import { config } from '@/config';
import { prisma } from '@/lib/prisma';
import { isStaffRole } from './roles';
import { currentRole } from './currentRole';
import { shoproSessionActive } from '@/services/shopro.service';
import type { JwtPayload } from '@/types';

export const STAFF_SESSION_MS = 12 * 60 * 60 * 1000;

export function sessionTokens(user: { id: string; email: string; role: string }, sid?: string, extra: { sso?: string } = {}) {
    if (isStaffRole(user.role) !== Boolean(sid)) throw new Error('Staff sign-in requires a verified session');
    // A SHOPRO session is a customer's, never staff's: the SHOPRO door refuses staff before here.
    if (extra.sso && isStaffRole(user.role)) throw new Error('Staff cannot hold a SHOPRO session');
    const claims = { sub: user.id, email: user.email, role: user.role, ...(sid && { sid }), ...(extra.sso && { sso: extra.sso }) };
    return {
        accessToken: jwt.sign(claims, config.JWT_SECRET, { expiresIn: config.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] }),
        refreshToken: jwt.sign(claims, config.JWT_REFRESH_SECRET, { expiresIn: config.JWT_REFRESH_EXPIRES_IN as jwt.SignOptions['expiresIn'] }),
    };
}

/** The DB expiry is absolute, including after refresh. Legacy staff and newly promoted
 * customer tokens both need a fresh MFA sign-in. Customer sessions keep their usual TTL. */
export async function sessionIsActive(payload: JwtPayload): Promise<boolean> {
    if (!payload.sub) return false;
    if (!payload.sid) {
        if (payload.role !== 'user' || await currentRole(payload.sub) !== 'user') return false;
        // Signed in through SHOPRO: only while SHOPRO still stands behind it.
        return payload.sso ? shoproSessionActive(payload) : true;
    }
    if (!isStaffRole(payload.role)) return false;
    return Boolean(await prisma.staff_sessions.findFirst({
        where: { id: payload.sid, user_id: payload.sub, expires_at: { gt: new Date() },
            users: { role: payload.role, banned_at: null } },
        select: { id: true },
    }));
}
