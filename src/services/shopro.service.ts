/**
 * What happens to an AirangGo account when someone signs in through SHOPRO.
 *
 * `lib/auth/shopro.ts` speaks the protocol; this decides who the person is here, keeps their
 * session honest with SHOPRO's, and clears them when SHOPRO says they have left.
 *
 * ## Who the person is
 *
 * SHOPRO tells us one thing: a subject, under its issuer. That pair is the key into
 * `identity_links`. Found, it names the account. Not found, the person is new to us, or an
 * AirangGo customer who has not linked yet, and SHOPRO sends no email to tell which. So a first
 * visit is held as a *pending* sign-in and the person chooses:
 *
 * - **Sign in to the AirangGo account they already have.** Proving they own it is proving they
 *   may attach SHOPRO to it (`linkSignedIn`).
 * - **Give an email and prove they receive mail there** (`startEmail`, `verifyEmail`). If an
 *   account already has that address it is theirs by the same proof a password reset accepts,
 *   and it is linked; otherwise an account is made.
 *
 * Never by a matching address alone: nothing SHOPRO sends proves anyone owns an address.
 *
 * ## Keeping in step with SHOPRO
 *
 * Our session is our own JWT, carrying an `sso` claim that names a record here. The record holds
 * SHOPRO's refresh token, sealed. At the earlier of the SHOPRO token's expiry and five minutes
 * after the last check, the next request asks SHOPRO again; a refusal ends our session too.
 *
 * Fails closed: if Redis or SHOPRO cannot answer when a check is due, the session ends. That is
 * stricter than the rest of auth (`sessionRevocation.ts` fails open), deliberately — SHOPRO's
 * guide says to end the session when revalidation fails, and a SHOPRO session we can no longer
 * confirm is one SHOPRO may already have ended.
 */

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { prisma } from '@/lib/prisma';
import { redis } from '@/lib/redis';
import { logger } from '@/lib/logger';
import { config } from '@/config';
import { fromNoReply } from '@/lib/brand';
import { sendMail } from '@/lib/email/mailer';
import { isStaffRole } from '@/lib/auth/roles';
import { revokeSessions } from '@/lib/auth/sessionRevocation';
import { seal, unseal } from '@/lib/auth/sealed';
import { recordOAuthEvent } from '@/lib/auth/oauthClients';
import { AuthRepository, normaliseEmail } from '@/repositories/auth.repository';
import {
    refresh, shoproEnabled, shoproSettings, verifyIdToken, ShoproError,
    type ShoproIdentity, type ShoproTokens, type ShoproEvent,
} from '@/lib/auth/shopro';

const authRepository = new AuthRepository();

/** Five minutes after the last check, at the latest, per SHOPRO's guide. */
export const REVALIDATE_AFTER_SECONDS = 5 * 60;
/** How long a first-visit choice stays open. */
export const PENDING_TTL_SECONDS = 15 * 60;
const CODE_TTL_SECONDS = 10 * 60;
const MAX_CODE_ATTEMPTS = 5;
const MAX_CODE_SENDS = 5;

const SEAL_REFRESH = 'shopro-refresh-token';

const pendingKey = (id: string) => `shopro:pending:${id}`;
const sessionKey = (id: string) => `shopro:session:${id}`;
const lockKey    = (id: string) => `shopro:session-lock:${id}`;
// Every open session record of one account, so all of them can be ended at once — by a
// withdrawal event, or by the person deleting their account — not only the one in hand.
const userSessionsKey = (userId: string) => `shopro:user-sessions:${userId}`;

/** Our longest-lived token, so a record never outlives every session that could name it. */
function sessionRecordTtl(): number {
    const units = { s: 1, m: 60, h: 3600, d: 86_400 } as const;
    const match = /^(\d+)([smhd])$/.exec(config.JWT_REFRESH_EXPIRES_IN ?? '');
    return match ? Number(match[1]) * units[match[2] as keyof typeof units] : 30 * 86_400;
}

/** A short id to quote on the error page and find in the audit table. */
export function traceId(): string {
    return randomBytes(6).toString('hex');
}

/** Why a SHOPRO step was refused, in words the routes turn into an error code. */
export class ShoproAccountError extends Error {
    constructor(readonly code:
        | 'pending_missing' | 'email_invalid' | 'code_invalid' | 'code_expired' | 'too_many_attempts'
        | 'too_many_codes' | 'staff_account' | 'account_banned' | 'already_linked' | 'linked_elsewhere'
        | 'mail_failed', message: string) {
        super(message);
        this.name = 'ShoproAccountError';
    }
}

// ── The link between a SHOPRO subject and an account ─────────────────────────

interface LinkRow { user_id: string; created_user: boolean }

export async function findLinkedUser(identity: Pick<ShoproIdentity, 'issuer' | 'subject'>): Promise<string | null> {
    const [row] = await prisma.$queryRaw<LinkRow[]>`
        SELECT user_id, created_user FROM identity_links
        WHERE provider = ${identity.issuer} AND external_subject = ${identity.subject}
        LIMIT 1
    `;
    return row?.user_id ?? null;
}

/**
 * Attach a SHOPRO identity to an account. Refused, not overwritten, if either side already has
 * a different partner: moving a SHOPRO identity between accounts is a support case, not
 * something a sign-in should do quietly.
 */
async function link(userId: string, identity: Pick<ShoproIdentity, 'issuer' | 'subject'>, createdUser: boolean): Promise<void> {
    const existing = await findLinkedUser(identity);
    if (existing === userId) return;
    if (existing) throw new ShoproAccountError('linked_elsewhere', 'This SHOPRO account is already linked to another AirangGo account.');

    const [other] = await prisma.$queryRaw<{ external_subject: string }[]>`
        SELECT external_subject FROM identity_links WHERE user_id = ${userId}::uuid AND provider = ${identity.issuer} LIMIT 1
    `;
    if (other) throw new ShoproAccountError('already_linked', 'This AirangGo account is already linked to a different SHOPRO account.');

    await prisma.$executeRaw`
        INSERT INTO identity_links (user_id, provider, external_subject, verified_at, created_user)
        VALUES (${userId}::uuid, ${identity.issuer}, ${identity.subject}, now(), ${createdUser})
    `;
}

function assertMayUseShopro(user: { role: string; banned_at: Date | null }) {
    // A back-office account signs in with its own MFA and nothing else, as on the provider side.
    if (isStaffRole(user.role)) throw new ShoproAccountError('staff_account', 'Staff accounts cannot sign in with SHOPRO.');
    if (user.banned_at) throw new ShoproAccountError('account_banned', 'This account cannot sign in.');
}

// ── Sessions kept in step with SHOPRO ────────────────────────────────────────

interface SessionRecord {
    userId:      string;
    issuer:      string;
    subject:     string;
    /** Sealed SHOPRO refresh token, or null if SHOPRO issued none. */
    refresh:     string | null;
    /** Seconds since the epoch: when SHOPRO's own token runs out. */
    tokenExpires: number;
    /** Seconds since the epoch: when SHOPRO last confirmed the session. */
    validatedAt: number;
}

const now = () => Math.floor(Date.now() / 1000);

/** When the next check is due: the earlier of token expiry and five minutes after the last. */
export function revalidationDue(record: Pick<SessionRecord, 'tokenExpires' | 'validatedAt'>, at = now()): boolean {
    return at >= Math.min(record.tokenExpires, record.validatedAt + REVALIDATE_AFTER_SECONDS);
}

function expiryOf(tokens: ShoproTokens, idTokenExp: number | null): number {
    if (idTokenExp) return idTokenExp;
    if (typeof tokens.expires_in === 'number' && tokens.expires_in > 0) return now() + tokens.expires_in;
    return now() + REVALIDATE_AFTER_SECONDS;
}

/** Start a session record for a person SHOPRO just signed in. Returns the id our JWT carries. */
async function openSession(userId: string, identity: ShoproIdentity, tokens: ShoproTokens): Promise<string> {
    const id = randomBytes(18).toString('base64url');
    const record: SessionRecord = {
        userId,
        issuer:       identity.issuer,
        subject:      identity.subject,
        refresh:      tokens.refresh_token ? seal(SEAL_REFRESH, tokens.refresh_token) : null,
        tokenExpires: expiryOf(tokens, identity.expires),
        validatedAt:  now(),
    };
    await redis.set(sessionKey(id), JSON.stringify(record), 'EX', sessionRecordTtl());
    // Best effort: a missing index entry costs only the early end of that one record, which
    // still expires and whose JWT is revoked anyway.
    try {
        await redis.sadd(userSessionsKey(userId), id);
        await redis.expire(userSessionsKey(userId), sessionRecordTtl());
    } catch { /* see above */ }
    return id;
}

/**
 * End every SHOPRO session record an account holds, and with them the refresh tokens.
 *
 * Revoking our JWTs already stops them being used; this also discards SHOPRO's refresh tokens
 * rather than leaving them in Redis until they expire.
 */
export async function closeUserSessions(userId: string): Promise<void> {
    try {
        const ids = await redis.smembers(userSessionsKey(userId));
        await redis.del(...ids.map(sessionKey), userSessionsKey(userId));
    } catch (err) {
        logger.warn('[shopro] could not close every session record', { error: (err as Error).message });
    }
}

/** Forget a session record — on sign-out, so the refresh token it holds is gone too. */
export async function closeSession(id: string | undefined): Promise<void> {
    if (!id) return;
    await redis.del(sessionKey(id)).catch(() => {});
}

async function readSession(id: string): Promise<SessionRecord | null> {
    const raw = await redis.get(sessionKey(id));
    return raw ? JSON.parse(raw) as SessionRecord : null;
}

/** Ask SHOPRO again. True if the session stands, with the record updated; false if it is over. */
async function revalidate(id: string, record: SessionRecord): Promise<boolean> {
    const trace = traceId();
    const fail = async (reason: string, category: string) => {
        await redis.del(sessionKey(id)).catch(() => {});
        await recordOAuthEvent({
            event: 'shopro_session_ended', userId: record.userId,
            detail: { reason, category, trace, issuer: record.issuer },
        });
        logger.warn('[shopro] session ended at revalidation', { reason, category, trace });
        return false;
    };

    const refreshToken = record.refresh ? unseal<string>(SEAL_REFRESH, record.refresh) : null;
    if (!refreshToken) return fail('no_refresh_token', 'expired');

    try {
        const tokens = await refresh(refreshToken);
        let expires: number | null = null;
        if (tokens.id_token) {
            const again = await verifyIdToken(tokens.id_token, null);
            // The same person, or this is not a renewal of their session.
            if (again.subject !== record.subject) return fail('subject_changed', 'invalid');
            expires = again.expires;
        }
        const next: SessionRecord = {
            ...record,
            // SHOPRO may rotate the refresh token; when it does the old one is already dead.
            refresh:      tokens.refresh_token ? seal(SEAL_REFRESH, tokens.refresh_token) : record.refresh,
            tokenExpires: expiryOf(tokens, expires),
            validatedAt:  now(),
        };
        await redis.set(sessionKey(id), JSON.stringify(next), 'EX', sessionRecordTtl());
        return true;
    } catch (err) {
        const category = err instanceof ShoproError ? err.category : 'unavailable';
        return fail((err as Error).message, category);
    }
}

/**
 * Whether a session our JWT names is still one SHOPRO stands behind. Called on every
 * authenticated request that carries an `sso` claim (`sessionIsActive`).
 *
 * Two requests can find the check due at once. Only one asks SHOPRO — a rotated refresh token
 * redeemed twice is, to SHOPRO, theft, and ends the session — and the other waits briefly for
 * its answer.
 */
export async function shoproSessionActive(payload: { sub: string; sso?: string }): Promise<boolean> {
    if (!payload.sso) return true;
    // A SHOPRO session presented to a process that is not serving SHOPRO sign-in — CheapestGo's,
    // or AirangGo's with the settings removed — is not a session there.
    if (!shoproEnabled()) return false;

    try {
        const record = await readSession(payload.sso);
        if (!record || record.userId !== payload.sub) return false;
        if (!revalidationDue(record)) return true;

        const locked = await redis.set(lockKey(payload.sso), '1', 'EX', 15, 'NX');
        if (locked) {
            try { return await revalidate(payload.sso, record); }
            finally { await redis.del(lockKey(payload.sso)).catch(() => {}); }
        }

        for (let i = 0; i < 20; i++) {
            await new Promise(r => setTimeout(r, 250));
            const latest = await readSession(payload.sso);
            if (!latest) return false;
            if (!revalidationDue(latest)) return true;
        }
        return false;
    } catch (err) {
        logger.error('[shopro] session check failed; ending the session', { err });
        return false;
    }
}

// ── After the callback ───────────────────────────────────────────────────────

export type CallbackOutcome =
    | { kind: 'signed_in'; userId: string; sso: string; user: { id: string; email: string; role: string } }
    | { kind: 'pending'; pendingId: string };

interface PendingRecord {
    identity: ShoproIdentity;
    /** Sealed: the token response, held only until the person chooses. */
    tokens: string;
    returnPath: string;
    email?: string;
    codeHash?: string;
    codeExpires?: number;
    attempts: number;
    sends: number;
}

/**
 * The callback has a verified SHOPRO identity. Sign in the linked account, or hold the sign-in
 * open for the person to say which account is theirs.
 */
export async function completeCallback(identity: ShoproIdentity, tokens: ShoproTokens, returnPath: string): Promise<CallbackOutcome> {
    const userId = await findLinkedUser(identity);
    if (userId) {
        const user = await authRepository.findById(userId);
        if (user) {
            assertMayUseShopro(user);
            const sso = await openSession(user.id, identity, tokens);
            return { kind: 'signed_in', userId: user.id, sso, user };
        }
    }

    const pendingId = randomBytes(18).toString('base64url');
    const record: PendingRecord = { identity, tokens: seal('shopro-pending-tokens', tokens), returnPath, attempts: 0, sends: 0 };
    await redis.set(pendingKey(pendingId), JSON.stringify(record), 'EX', PENDING_TTL_SECONDS);
    return { kind: 'pending', pendingId };
}

async function readPending(pendingId: string | undefined): Promise<PendingRecord> {
    if (!pendingId) throw new ShoproAccountError('pending_missing', 'No SHOPRO sign-in is waiting.');
    const raw = await redis.get(pendingKey(pendingId));
    if (!raw) throw new ShoproAccountError('pending_missing', 'The SHOPRO sign-in has expired. Start again from SHOPRO.');
    return JSON.parse(raw) as PendingRecord;
}

async function writePending(pendingId: string, record: PendingRecord) {
    // KEEPTTL: the first-visit window is fifteen minutes from the callback, not from the last click.
    await redis.set(pendingKey(pendingId), JSON.stringify(record), 'KEEPTTL');
}

/** What the first-visit page needs to show: whether anything is waiting, and where a code went. */
export async function pendingSummary(pendingId: string | undefined): Promise<{ email: string | null } | null> {
    try {
        const record = await readPending(pendingId);
        return { email: record.codeHash ? record.email ?? null : null };
    } catch {
        return null;
    }
}

const hashCode = (pendingId: string, code: string) =>
    createHash('sha256').update(`${pendingId}:${code}`).digest('hex');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Send a six-digit code to the address the person gave. */
export async function startEmail(pendingId: string | undefined, rawEmail: unknown): Promise<{ email: string }> {
    const record = await readPending(pendingId);
    const email = typeof rawEmail === 'string' ? normaliseEmail(rawEmail) : '';
    if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
        throw new ShoproAccountError('email_invalid', 'Enter a valid email address.');
    }
    if (record.sends >= MAX_CODE_SENDS) {
        throw new ShoproAccountError('too_many_codes', 'Too many codes were sent. Start again from SHOPRO.');
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const next: PendingRecord = {
        ...record,
        email,
        codeHash:    hashCode(pendingId!, code),
        codeExpires: now() + CODE_TTL_SECONDS,
        attempts:    0,
        sends:       record.sends + 1,
    };
    await writePending(pendingId!, next);

    const sent = await sendMail({
        from:    fromNoReply(),
        to:      email,
        subject: 'AirangGo 이메일 인증 코드 / Your AirangGo verification code',
        html: [
            `<p>AirangGo 인증 코드: <strong style="font-size:20px;letter-spacing:4px">${code}</strong></p>`,
            '<p>10분 동안 유효합니다. 요청하지 않으셨다면 이 메일을 무시하세요.</p>',
            '<hr>',
            `<p>Your AirangGo verification code is <strong>${code}</strong>. It expires in 10 minutes.</p>`,
            '<p>If you did not ask for this, you can ignore this email.</p>',
        ].join(''),
    });
    if (!sent.ok) {
        logger.error('[shopro] verification email failed', { error: sent.error });
        throw new ShoproAccountError('mail_failed', 'The code could not be sent. Try again shortly.');
    }
    return { email };
}

export interface FinishedSignIn {
    user:       { id: string; email: string; role: string };
    sso:        string;
    returnPath: string;
    linkedExisting: boolean;
}

async function finish(pendingId: string, record: PendingRecord, user: { id: string; email: string; role: string; banned_at: Date | null }, created: boolean): Promise<FinishedSignIn> {
    assertMayUseShopro(user);
    await link(user.id, record.identity, created);

    const tokens = unseal<ShoproTokens>('shopro-pending-tokens', record.tokens) ?? {};
    const sso = await openSession(user.id, record.identity, tokens);
    await redis.del(pendingKey(pendingId)).catch(() => {});

    await recordOAuthEvent({
        event: 'shopro_linked', userId: user.id,
        detail: { issuer: record.identity.issuer, created_user: created },
    });
    return { user, sso, returnPath: record.returnPath, linkedExisting: !created };
}

/** Check the code. On success, the account with that address — made if there is none — is linked and signed in. */
export async function verifyEmail(pendingId: string | undefined, rawCode: unknown): Promise<FinishedSignIn> {
    const record = await readPending(pendingId);
    if (!record.codeHash || !record.email || !record.codeExpires) {
        throw new ShoproAccountError('code_invalid', 'Ask for a code first.');
    }
    if (now() > record.codeExpires) throw new ShoproAccountError('code_expired', 'The code has expired. Ask for a new one.');
    if (record.attempts >= MAX_CODE_ATTEMPTS) throw new ShoproAccountError('too_many_attempts', 'Too many wrong codes. Ask for a new one.');

    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    const given = Buffer.from(hashCode(pendingId!, code));
    const wanted = Buffer.from(record.codeHash);
    if (!/^\d{6}$/.test(code) || given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
        await writePending(pendingId!, { ...record, attempts: record.attempts + 1 });
        throw new ShoproAccountError('code_invalid', 'That code is not right.');
    }

    const { user, created } = await authRepository.findOrCreateByVerifiedEmail(record.email);
    return finish(pendingId!, record, user, created);
}

/** The person signed in to the AirangGo account they already had: attach SHOPRO to it. */
export async function linkSignedIn(pendingId: string | undefined, userId: string): Promise<FinishedSignIn> {
    const record = await readPending(pendingId);
    const user = await authRepository.findById(userId);
    if (!user) throw new ShoproAccountError('pending_missing', 'No such account.');
    return finish(pendingId!, record, user, false);
}

// ── Leaving SHOPRO ───────────────────────────────────────────────────────────

export type WithdrawalOutcome = 'duplicate' | 'no_account' | 'unlinked' | 'cleared';

/**
 * SHOPRO says this person has left SHOPRO.
 *
 * What changes, as agreed with the business on 2026-12-21:
 * - Every session the account holds ends, and the SHOPRO link is removed.
 * - An account SHOPRO sign-in made has its personal details removed: name, email, phone, photo,
 *   date of birth, nationality. Bookings, payments and their receipts are kept — they are records
 *   of sales the business must hold, and they keep their own copy of the traveller's details.
 * - An account the person had before linking stays theirs, unlinked.
 *
 * Idempotent by the event's own id: a resend of a completed event changes nothing.
 */
export async function handleWithdrawal(event: ShoproEvent): Promise<WithdrawalOutcome> {
    const issuer = shoproSettings()!.issuer;

    const [existing] = await prisma.$queryRaw<{ completed_at: Date | null; outcome: string | null }[]>`
        SELECT completed_at, outcome FROM partner_identity_events WHERE provider = ${issuer} AND event_id = ${event.id}
    `;
    if (existing?.completed_at) return 'duplicate';
    if (!existing) {
        await prisma.$executeRaw`
            INSERT INTO partner_identity_events (provider, event_id, subject, event_types)
            VALUES (${issuer}, ${event.id}, ${event.subject}, ${event.types})
            ON CONFLICT (provider, event_id) DO NOTHING
        `;
    }

    const [linked] = await prisma.$queryRaw<LinkRow[]>`
        SELECT user_id, created_user FROM identity_links WHERE provider = ${issuer} AND external_subject = ${event.subject} LIMIT 1
    `;

    let outcome: WithdrawalOutcome = 'no_account';
    if (linked) {
        await revokeSessions(linked.user_id, { includeThisSecond: true });
        await closeUserSessions(linked.user_id);

        await prisma.$transaction(async tx => {
            await tx.$executeRaw`DELETE FROM identity_links WHERE provider = ${issuer} AND external_subject = ${event.subject}`;
            if (!linked.created_user) return;

            const user = await tx.users.findUnique({ where: { id: linked.user_id }, select: { role: true } });
            // Never clears a back-office account, whatever a link says.
            if (!user || isStaffRole(user.role)) return;

            await tx.users.update({
                where: { id: linked.user_id },
                data: {
                    // Unique and never deliverable: `.invalid` is reserved (RFC 2606), so nothing
                    // is ever sent to it and it cannot collide with a real address.
                    email:         `withdrawn+${linked.user_id}@withdrawn.invalid`,
                    password_hash: null,
                    first_name:    null,
                    last_name:     null,
                    avatar_url:    null,
                    birth_date:    null,
                    updated_at:    new Date(),
                },
            });
            await tx.profiles.updateMany({
                where: { id: linked.user_id },
                data:  { email: null, full_name: null, phone: null, avatar_url: null, nationality: null, updated_at: new Date() },
            });
        });
        outcome = linked.created_user ? 'cleared' : 'unlinked';
    }

    await prisma.$executeRaw`
        UPDATE partner_identity_events SET completed_at = now(), outcome = ${outcome}
        WHERE provider = ${issuer} AND event_id = ${event.id}
    `;
    await recordOAuthEvent({
        event: 'shopro_withdrawal', userId: linked?.user_id ?? null,
        detail: { issuer, event_id: event.id, outcome },
    });
    return outcome;
}
