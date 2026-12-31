/**
 * What happens to an AirangGo account when someone signs in through SHOPRO.
 *
 * `lib/auth/shopro.ts` speaks the protocol; this decides who the person is here, keeps their
 * session honest with SHOPRO's, and clears them when SHOPRO says they have left.
 *
 * ## Who the person is
 *
 * SHOPRO tells us one thing: a subject, under its issuer. That pair is the key into
 * `identity_links`. Found, it names the account. Not found, an account is made for the member
 * and they are signed in at once: SHOPRO's Travel button opens AirangGo already signed in, with
 * no email or form on the way (decided with the business on 2026-12-28, replacing the first-visit
 * email step of 2026-12-21). SHOPRO shares no email, so that account holds none
 * (`lib/users/accountEmail`); each booking asks for the address its confirmation goes to.
 *
 * A member who already had an AirangGo account keeps it by connecting SHOPRO to it: signed in to
 * that account, they press "Connect SHOPRO" (`/auth/shopro/start?connect=1`), and an account
 * SHOPRO sign-in made for them earlier is merged into it with its bookings (`mergeInto`). Owning
 * both is proved by signing in to both, never by a matching address.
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

import { randomBytes, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { redis } from '@/lib/redis';
import { logger } from '@/lib/logger';
import { config } from '@/config';
import { isStaffRole } from '@/lib/auth/roles';
import { revokeSessions } from '@/lib/auth/sessionRevocation';
import { seal, unseal } from '@/lib/auth/sealed';
import { recordOAuthEvent } from '@/lib/auth/oauthClients';
import { AuthRepository } from '@/repositories/auth.repository';
import { clearAccount } from '@/repositories/users.repository';
import { accountDeletedEvents, deliverDue } from '@/services/partnerEvents.service';
import { initialPreferences } from '@/lib/users/onboarding';
import { isDeliverableEmail, noEmailAddress } from '@/lib/users/accountEmail';
import {
    refresh, shoproEnabled, shoproSettings, verifyIdToken, ShoproError,
    type ShoproIdentity, type ShoproTokens, type ShoproEvent,
} from '@/lib/auth/shopro';

const authRepository = new AuthRepository();

/** Five minutes after the last check, at the latest, per SHOPRO's guide. */
export const REVALIDATE_AFTER_SECONDS = 5 * 60;

const SEAL_REFRESH = 'shopro-refresh-token';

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
        | 'account_missing' | 'staff_account' | 'account_banned' | 'already_linked' | 'linked_elsewhere',
        message: string) {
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

export interface SignedIn {
    user:    { id: string; email: string; role: string };
    /** The SHOPRO session record a new session names; null when connecting to a signed-in account. */
    sso:     string | null;
    /** An account was made for this person just now. */
    created: boolean;
    /** An account SHOPRO sign-in had made was folded into the account signed in to. */
    merged:  boolean;
}

/** Tables whose rows belong to the person and move with them when two accounts merge. */
const MOVED_ON_MERGE = [
    'bookings', 'flight_bookings', 'hotel_bookings', 'unified_bookings', 'golf_bookings',
    'booking_sessions', 'refund_logs', 'voucher_usage', 'saved_trips', 'price_alerts',
    'flight_searches', 'support_conversations', 'notifications',
] as const;

/**
 * The callback has a verified SHOPRO identity.
 *
 * - Linked already: that account is signed in.
 * - Not linked: an account is made for it and signed in. SHOPRO shares no email and its members
 *   go straight in, so the account holds no address (`noEmailAddress`); a booking asks for one.
 * - `linkTo`: the person started from "Connect SHOPRO" while signed in to an AirangGo account
 *   they already had. SHOPRO is attached to that account, and an account SHOPRO sign-in made for
 *   them earlier is merged into it, bookings and all.
 */
export async function completeCallback(
    identity: ShoproIdentity,
    tokens: ShoproTokens,
    opts: { linkTo?: string | null } = {},
): Promise<SignedIn> {
    if (opts.linkTo) return connectToAccount(opts.linkTo, identity, tokens);

    const linkedId = await findLinkedUser(identity);
    const existing = linkedId ? await authRepository.findById(linkedId) : null;
    const user = existing ?? await createForShopro(identity);
    assertMayUseShopro(user);
    const sso = await openSession(user.id, identity, tokens);
    return { user, sso, created: !existing, merged: false };
}

/**
 * A new account for a SHOPRO member, with its link, in one transaction: an account without its
 * link could never be signed in to again.
 *
 * Two callbacks for the same new member can race (a double click on SHOPRO's Travel button). The
 * link's unique key lets one of them win; the other finds the winner's account and uses it.
 */
async function createForShopro(identity: Pick<ShoproIdentity, 'issuer' | 'subject'>) {
    const id = randomUUID();
    try {
        return await prisma.$transaction(async tx => {
            const user = await tx.users.create({ data: { id, email: noEmailAddress(id), role: 'user' } });
            // A trigger copies the email into the profile as the user row lands; a placeholder
            // has no place there.
            await tx.profiles.upsert({
                where:  { id },
                update: { email: null, preferences: initialPreferences() },
                create: { id, email: null, preferences: initialPreferences() },
            });
            await tx.$executeRaw`
                INSERT INTO identity_links (user_id, provider, external_subject, verified_at, created_user)
                VALUES (${id}::uuid, ${identity.issuer}, ${identity.subject}, now(), ${true})
            `;
            return user;
        });
    } catch (err) {
        const winner = await findLinkedUser(identity);
        const user = winner ? await authRepository.findById(winner) : null;
        if (user) return user;
        throw err;
    }
}

/**
 * An account SHOPRO sign-in made that the person has never given a way in of its own: no
 * password and no email. Only such an account may be folded into another; anything else is a
 * person's own account and moving SHOPRO off it is a support case.
 */
async function isShoproOnlyAccount(userId: string): Promise<boolean> {
    const [row] = await prisma.$queryRaw<{ email: string; password_hash: string | null; role: string; created_user: boolean }[]>`
        SELECT u.email, u.password_hash, u.role, l.created_user
        FROM users u JOIN identity_links l ON l.user_id = u.id
        WHERE u.id = ${userId}::uuid AND l.provider = ${shoproSettings()!.issuer}
        LIMIT 1
    `;
    return Boolean(row && row.created_user && !row.password_hash && !isDeliverableEmail(row.email) && !isStaffRole(row.role));
}

/** Attach SHOPRO to the account the person signed in to, merging an account SHOPRO made earlier. */
async function connectToAccount(targetId: string, identity: ShoproIdentity, tokens: ShoproTokens): Promise<SignedIn> {
    const target = await authRepository.findById(targetId);
    if (!target) throw new ShoproAccountError('account_missing', 'Sign in to your AirangGo account again, then connect SHOPRO.');
    assertMayUseShopro(target);

    const current = await findLinkedUser(identity);
    let merged = false;
    if (!current) {
        await link(target.id, identity, false);
    } else if (current !== target.id) {
        if (!await isShoproOnlyAccount(current)) {
            throw new ShoproAccountError('linked_elsewhere', 'This SHOPRO account is already linked to another AirangGo account.');
        }
        await mergeInto(current, target.id, identity);
        merged = true;
    }

    // The person keeps the session they signed in with: connecting SHOPRO to an account that has
    // a way in of its own does not make that session hang on SHOPRO's.
    void tokens;
    return { user: target, sso: null, created: false, merged };
}

/**
 * Fold the account SHOPRO sign-in made (`fromId`) into the person's own account (`toId`).
 *
 * Every booking, payment trail, saved trip, alert and support case moves, in one transaction, so
 * none can be left behind or lost. Details the person's own account lacks (name, birth date,
 * phone, nationality) are filled from the other; nothing on their own account is overwritten.
 * The other account is then closed exactly as a deletion closes one, which tells any partner it
 * signed in to with AirangGo that the login is gone, and SHOPRO's link moves to `toId`.
 */
async function mergeInto(fromId: string, toId: string, identity: Pick<ShoproIdentity, 'issuer' | 'subject'>): Promise<void> {
    const partnerEvents = await accountDeletedEvents(fromId);

    await prisma.$transaction(async tx => {
        const [other] = await tx.$queryRaw<{ external_subject: string }[]>`
            SELECT external_subject FROM identity_links WHERE user_id = ${toId}::uuid AND provider = ${identity.issuer} LIMIT 1
        `;
        if (other) throw new ShoproAccountError('already_linked', 'This AirangGo account is already linked to a different SHOPRO account.');

        for (const table of MOVED_ON_MERGE) {
            await tx.$executeRaw`UPDATE ${Prisma.raw(table)} SET user_id = ${toId}::uuid WHERE user_id = ${fromId}::uuid`;
        }
        await tx.$executeRaw`
            UPDATE users t SET first_name = COALESCE(t.first_name, f.first_name),
                               last_name  = COALESCE(t.last_name, f.last_name),
                               birth_date = COALESCE(t.birth_date, f.birth_date),
                               updated_at = now()
            FROM users f WHERE t.id = ${toId}::uuid AND f.id = ${fromId}::uuid
        `;
        await tx.$executeRaw`
            UPDATE profiles t SET phone       = COALESCE(t.phone, f.phone),
                                  nationality = COALESCE(t.nationality, f.nationality),
                                  updated_at  = now()
            FROM profiles f WHERE t.id = ${toId}::uuid AND f.id = ${fromId}::uuid
        `;

        await clearAccount(tx, fromId, partnerEvents);
        await tx.$executeRaw`
            INSERT INTO identity_links (user_id, provider, external_subject, verified_at, created_user)
            VALUES (${toId}::uuid, ${identity.issuer}, ${identity.subject}, now(), ${false})
        `;
    });

    await revokeSessions(fromId, { includeThisSecond: true });
    await closeUserSessions(fromId);
    await recordOAuthEvent({ event: 'shopro_merged', userId: toId, detail: { issuer: identity.issuer, merged_user: fromId } });
    void deliverDue(10).catch(err => logger.warn('[shopro] partner notice after merge not sent yet', { error: (err as Error).message }));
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
 * - A member with no AirangGo account here: nothing to remove, and the event is complete.
 *
 * Idempotent by the event's own id, also when SHOPRO sends the same event twice at once: the
 * event's row is locked while it is handled, so the second send waits and then finds it
 * complete. Everything is one transaction, marked complete only at its end; a failure part way
 * leaves the event incomplete, and SHOPRO's retry handles it from the start. Resolves only once
 * the deletion has really finished, which is when SHOPRO may be told it is complete.
 */
export async function handleWithdrawal(event: ShoproEvent): Promise<WithdrawalOutcome> {
    const issuer = shoproSettings()!.issuer;

    await prisma.$executeRaw`
        INSERT INTO partner_identity_events (provider, event_id, subject, event_types)
        VALUES (${issuer}, ${event.id}, ${event.subject}, ${event.types})
        ON CONFLICT (provider, event_id) DO NOTHING
    `;

    let userId: string | null = null;
    const outcome = await prisma.$transaction(async (tx): Promise<WithdrawalOutcome> => {
        const [row] = await tx.$queryRaw<{ completed_at: Date | null; subject: string }[]>`
            SELECT completed_at, subject FROM partner_identity_events
            WHERE provider = ${issuer} AND event_id = ${event.id}
            FOR UPDATE
        `;
        if (row?.completed_at) return 'duplicate';

        const [linked] = await tx.$queryRaw<LinkRow[]>`
            SELECT user_id, created_user FROM identity_links WHERE provider = ${issuer} AND external_subject = ${event.subject} LIMIT 1
        `;

        let result: WithdrawalOutcome = 'no_account';
        if (linked) {
            userId = linked.user_id;
            // Sessions first: if anything after this fails, the event stays incomplete and the
            // retry ends them again, which costs nothing.
            await revokeSessions(linked.user_id, { includeThisSecond: true });
            await closeUserSessions(linked.user_id);

            await tx.$executeRaw`DELETE FROM identity_links WHERE provider = ${issuer} AND external_subject = ${event.subject}`;
            result = 'unlinked';

            if (linked.created_user) {
                const user = await tx.users.findUnique({ where: { id: linked.user_id }, select: { role: true } });
                // Never clears a back-office account, whatever a link says.
                if (user && !isStaffRole(user.role)) {
                    await tx.users.update({
                        where: { id: linked.user_id },
                        data: {
                            // Unique and never deliverable: `.invalid` is reserved (RFC 2606), so
                            // nothing is ever sent to it and it cannot collide with a real address.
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
                    result = 'cleared';
                }
            }
        }

        await tx.$executeRaw`
            UPDATE partner_identity_events SET completed_at = now(), outcome = ${result}
            WHERE provider = ${issuer} AND event_id = ${event.id}
        `;
        return result;
    }, { timeout: 20_000 });

    if (outcome !== 'duplicate') {
        await recordOAuthEvent({
            event: 'shopro_withdrawal', userId,
            detail: { issuer, event_id: event.id, outcome },
        }).catch(err => logger.warn('[shopro] withdrawal done but not recorded', { error: (err as Error).message }));
    }
    return outcome;
}
