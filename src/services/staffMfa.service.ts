import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';
import type { Prisma } from '@prisma/client';
import { config } from '@/config';
import { prisma } from '@/lib/prisma';
import { logAdminAction } from '@/lib/admin/audit';
import { isStaffRole } from '@/lib/auth/roles';
import { sessionTokens, STAFF_SESSION_MS } from '@/lib/auth/staffSessions';
import { mailConfigured, mailTransport, sendMail } from '@/lib/email/mailer';
import { AppError } from '@/middleware/error.middleware';

export const MFA_WINDOW_MS = 10 * 60_000;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const enrollmentHash = (token: string, code: string) => createHmac('sha256', token).update(code).digest('hex');
const invalid = () => new AppError(401, 'Invalid or expired sign-in challenge', 'MFA_INVALID');
type Identity = { id: string; role: string; email: string; password_hash: string | null; banned_at: Date | null };

function encryptionKey() {
    const encoded = config.STAFF_MFA_ENCRYPTION_KEY ?? '';
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encoded) {
        throw new AppError(503, 'Staff authentication is unavailable', 'MFA_UNAVAILABLE');
    }
    return key;
}

function seal(userId: string, secret: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
    cipher.setAAD(Buffer.from(userId));
    const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function authenticator(user: { id: string; email: string }, sealed: string) {
    const bytes = Buffer.from(sealed, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(user.id));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const secret = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString();
    return new TOTP({ issuer: 'CheapestGo Staff', label: user.email, secret, digits: 6, period: 30 });
}

/** One budget per staff account across instances, challenges and IP addresses. */
export async function countStaffAttempt(user: Pick<Identity, 'id' | 'role' | 'email'>) {
    const updated = await prisma.$executeRaw`
        INSERT INTO staff_mfa (user_id, attempts, window_end) VALUES (${user.id}::uuid, 1, now() + interval '15 minutes')
        ON CONFLICT (user_id) DO UPDATE SET
            attempts = CASE WHEN staff_mfa.window_end <= now() THEN 1 ELSE staff_mfa.attempts + 1 END,
            window_end = CASE WHEN staff_mfa.window_end <= now() THEN EXCLUDED.window_end ELSE staff_mfa.window_end END
        WHERE staff_mfa.window_end <= now() OR staff_mfa.attempts < 10`;
    if (!updated) {
        void logAdminAction({ action: 'login_failed', adminId: user.id, actorRole: user.role, reason: 'staff sign-in throttled' });
        throw new AppError(429, 'Too many sign-in attempts. Try again later.', 'RATE_LIMITED');
    }
}

async function lockAccount(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
    const user = await tx.users.findUnique({ where: { id } });
    if (!user || user.banned_at || !isStaffRole(user.role)) throw invalid();
    return user;
}

export async function beginStaffMfa(identity: Identity) {
    encryptionKey();
    const token = randomBytes(32).toString('base64url');
    const code = randomInt(100_000_000).toString().padStart(8, '0');
    const enroll = await prisma.$transaction(async tx => {
        const user = await lockAccount(tx, identity.id);
        if (user.email !== identity.email || user.password_hash !== identity.password_hash || user.role !== identity.role) throw invalid();
        const factor = await tx.staff_mfa.findUnique({ where: { user_id: user.id } });
        const data = {
            challenge_hash: hash(token), challenge_expires_at: new Date(Date.now() + MFA_WINDOW_MS),
            enrollment_hash: factor?.secret ? null : enrollmentHash(token, code), pending_secret: null,
        };
        await tx.staff_mfa.upsert({ where: { user_id: user.id }, update: data, create: { user_id: user.id, ...data } });
        return !factor?.secret;
    });
    if (enroll) {
        // A password alone must never let somebody bind the account's first authenticator.
        if (!mailConfigured() || mailTransport() === 'log' || !(await sendMail({
            to: identity.email, subject: 'Set up your CheapestGo Staff authenticator',
            html: `<p>Your enrollment code is <b>${code}</b>. It expires in 10 minutes.</p>`,
        })).ok) throw new AppError(503, 'Could not deliver the enrollment code', 'MFA_ENROLLMENT_UNAVAILABLE');
    }
    return { token, step: enroll ? 'enroll' as const : 'verify' as const };
}

async function challengeOwner(token: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw invalid();
    const row = await prisma.staff_mfa.findFirst({ where: {
        challenge_hash: hash(token), challenge_expires_at: { gt: new Date() },
    }, select: { users: { select: { id: true, role: true, email: true } } } });
    if (!row) throw invalid();
    await countStaffAttempt(row.users);
    return row.users;
}

function failed(user: Pick<Identity, 'id' | 'role'>) {
    void logAdminAction({ action: 'login_failed', adminId: user.id, actorRole: user.role, reason: 'invalid MFA verification' });
    return invalid();
}

export async function prepareAuthenticator(token: string, code: string) {
    const user = await challengeOwner(token);
    const secret = new Secret({ size: 20 });
    const sealed = seal(user.id, secret.base32);
    const updated = await prisma.staff_mfa.updateMany({ where: {
        user_id: user.id, secret: null, challenge_hash: hash(token), challenge_expires_at: { gt: new Date() },
        enrollment_hash: enrollmentHash(token, code),
    }, data: { enrollment_hash: null, pending_secret: sealed } });
    if (!updated.count) throw failed(user);
    return { uri: authenticator(user, sealed).toString() };
}

export async function completeStaffMfa(token: string, code: string, userAgent?: string) {
    const owner = await challengeOwner(token);
    const result = await prisma.$transaction(async tx => {
        const user = await lockAccount(tx, owner.id);
        const factor = await tx.staff_mfa.findFirst({ where: {
            user_id: user.id, challenge_hash: hash(token), challenge_expires_at: { gt: new Date() }, enrollment_hash: null,
        } });
        const secret = factor?.secret ?? factor?.pending_secret;
        if (!factor || !secret) throw failed(user);
        const totp = authenticator(user, secret);
        const timestamp = Date.now();
        const delta = totp.validate({ token: code, timestamp, window: 1 });
        if (delta === null) throw failed(user);
        const step = BigInt(totp.counter({ timestamp }) + delta);
        if (factor.last_step !== null && step <= factor.last_step) throw failed(user);

        await tx.staff_mfa.update({ where: { user_id: user.id }, data: {
            secret, last_step: step, challenge_hash: null, challenge_expires_at: null,
            pending_secret: null, attempts: 0,
        } });
        const session = await tx.staff_sessions.create({ data: {
            user_id: user.id, expires_at: new Date(timestamp + STAFF_SESSION_MS), user_agent: userAgent?.slice(0, 256),
        } });
        const { password_hash: _passwordHash, ...safeUser } = user;
        return { user: safeUser, ...sessionTokens(user, session.id) };
    });
    void logAdminAction({ action: 'login', adminId: owner.id, adminEmail: owner.email, actorRole: owner.role });
    return result;
}
