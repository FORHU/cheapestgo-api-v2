import jwt from 'jsonwebtoken';
import { config } from '@/config';
import { prisma } from '@/lib/prisma';
import { isStaffRole } from './roles';
import { currentRole } from './currentRole';
import type { JwtPayload } from '@/types';

export const STAFF_SESSION_MS = 12 * 60 * 60 * 1000;

export function sessionTokens(user: { id: string; email: string; role: string }, sid?: string) {
    if (isStaffRole(user.role) !== Boolean(sid)) throw new Error('Staff sign-in requires a verified session');
    const claims = { sub: user.id, email: user.email, role: user.role, ...(sid && { sid }) };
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
        return payload.role === 'user' && await currentRole(payload.sub) === 'user';
    }
    if (!isStaffRole(payload.role)) return false;
    return Boolean(await prisma.staff_sessions.findFirst({
        where: { id: payload.sid, user_id: payload.sub, expires_at: { gt: new Date() },
            users: { role: payload.role, banned_at: null } },
        select: { id: true },
    }));
}
