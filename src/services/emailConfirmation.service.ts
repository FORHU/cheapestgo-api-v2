/**
 * Proving that a person receives mail at an account's address.
 *
 * **Signing up.** A new email-and-password sign-up does not make an account. It makes a pending
 * row, emails a six-digit code, and hands the browser a token. The account is made only when the
 * same browser sends the token back with the code, so nobody can take an address they cannot read
 * mail at, and two people signing up with one address cannot finish each other's sign-up: the code
 * is in the owner's inbox, the token in the browser that asked. What sign-up reveals about an
 * address is unchanged: an address that already has an account is refused as `EMAIL_TAKEN`, as
 * it was before; an address with only a pending sign-up is not, and anyone may start another.
 *
 * **Confirming an existing account.** Accounts made before this, and accounts made through the
 * old `/auth/register` door the phone app still uses, have no proof on record. They keep working.
 * A signed-in person can confirm with the same kind of code from the account page; a completed
 * password reset or a Google sign-in confirms the address too.
 *
 * **Unconfirmed accounts and Google.** Until it is confirmed, an account's password is only known
 * to have been set by somebody who typed the address. When a Google sign-in with a verified address
 * reaches such an account, the person signing in is the address's owner, so whatever was set
 * without proof ends: the password, every session, any SHOPRO link and pending reset. See
 * `secureGoogleSignIn`.
 */

import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { AppError } from '@/middleware/error.middleware';
import { normaliseEmail } from '@/repositories/auth.repository';
import { initialPreferences } from '@/lib/users/onboarding';
import { checkName } from '@/lib/users/names';
import { isDeliverableEmail } from '@/lib/users/accountEmail';
import { assertPasswordAcceptable } from '@/lib/auth/password';
import { revokeSessions } from '@/lib/auth/sessionRevocation';
import {
    CODE_TTL_MS, MAX_ATTEMPTS, MAX_CODES_PER_ADDRESS_PER_HOUR, MAX_SENDS, PENDING_TTL_MS, RESEND_COOLDOWN_MS,
    canDeliverCodes, codeDigest, codeMatches, deliverCode, mailLocale, newCode, newToken, tokenDigest,
} from '@/lib/auth/emailCodes';

type Client = Pick<typeof prisma, '$queryRaw' | '$executeRaw'>;

interface CodeRow {
    id: string;
    purpose: 'signup' | 'confirm';
    email: string;
    user_id: string | null;
    password_hash: string | null;
    first_name: string | null;
    last_name: string | null;
    locale: string | null;
    code_hash: string;
    code_expires_at: Date;
    attempts: number;
    sends: number;
    last_sent_at: Date;
}

const unavailable = () => new AppError(503, "We can't send email right now. Please try again later.", 'EMAIL_UNAVAILABLE');
const tooMany = () => new AppError(429, 'Too many codes have been sent. Please wait a while and try again.', 'RATE_LIMITED');
const expiredSignup = () => new AppError(400, 'This sign-up has expired. Please start again.', 'SIGNUP_EXPIRED');
const taken = () => new AppError(409, 'Email already in use', 'EMAIL_TAKEN');

// ── State of an address ─────────────────────────────────────────────────────

export async function isEmailVerified(userId: string, client: Client = prisma): Promise<boolean> {
    const [row] = await client.$queryRaw<{ verified: boolean }[]>`
        SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE id = ${userId}::uuid`;
    return Boolean(row?.verified);
}

/** Records that the account's current address has just been proved. Kept if already set. */
export async function markEmailVerified(userId: string, client: Client = prisma): Promise<void> {
    await client.$executeRaw`
        UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = ${userId}::uuid`;
}

// ── Sending ─────────────────────────────────────────────────────────────────

/** Codes sent to an address in the last hour, across every row for it. */
async function sentLastHour(email: string): Promise<number> {
    const [row] = await prisma.$queryRaw<{ sent: number }[]>`
        SELECT COALESCE(SUM(sends), 0)::int AS sent FROM email_codes
        WHERE email = ${email} AND last_sent_at > now() - interval '1 hour'`;
    return row?.sent ?? 0;
}

async function clearStale(): Promise<void> {
    await prisma.$executeRaw`
        DELETE FROM email_codes WHERE created_at < ${new Date(Date.now() - PENDING_TTL_MS)}`;
}

/**
 * Wrong, expired and spent codes. On a wrong code the attempt is counted outside the transaction
 * that found it, so the refusal that follows cannot roll the count back.
 */
type Check = { ok: true } | { ok: false; error: AppError; countAttempt: boolean };

function checkCode(row: CodeRow, code: string): Check {
    if (row.attempts >= MAX_ATTEMPTS) {
        return { ok: false, countAttempt: false, error: new AppError(400, 'Too many wrong codes. Send a new code and try again.', 'CODE_LOCKED') };
    }
    if (row.code_expires_at.getTime() <= Date.now()) {
        return { ok: false, countAttempt: false, error: new AppError(400, 'That code has expired. Send a new code and try again.', 'CODE_EXPIRED') };
    }
    if (!codeMatches(row.id, code, row.code_hash)) {
        const left = MAX_ATTEMPTS - row.attempts - 1;
        return {
            ok: false, countAttempt: true,
            error: new AppError(400, "That code isn't right.", 'CODE_INVALID', { attemptsLeft: Math.max(0, left) }),
        };
    }
    return { ok: true };
}

async function countAttempt(rowId: string): Promise<void> {
    await prisma.$executeRaw`UPDATE email_codes SET attempts = attempts + 1 WHERE id = ${rowId}::uuid`;
}

/** A new code for an existing row, within its limits. */
async function sendAgain(row: CodeRow): Promise<{ codeExpiresAt: Date }> {
    if (row.sends >= MAX_SENDS) throw tooMany();
    if (row.last_sent_at.getTime() > Date.now() - RESEND_COOLDOWN_MS) {
        throw new AppError(429, 'Please wait a minute before asking for another code.', 'RESEND_TOO_SOON', {
            retryAfterSeconds: Math.ceil((row.last_sent_at.getTime() + RESEND_COOLDOWN_MS - Date.now()) / 1000),
        });
    }
    if (!canDeliverCodes()) throw unavailable();
    if (await sentLastHour(row.email) >= MAX_CODES_PER_ADDRESS_PER_HOUR) throw tooMany();

    const code = newCode();
    const codeExpiresAt = new Date(Date.now() + CODE_TTL_MS);
    await prisma.$executeRaw`
        UPDATE email_codes
           SET code_hash = ${codeDigest(row.id, code)}, code_expires_at = ${codeExpiresAt},
               attempts = 0, sends = sends + 1, last_sent_at = now()
         WHERE id = ${row.id}::uuid`;
    if (!await deliverCode(row.email, code, mailLocale(row.locale))) throw unavailable();
    return { codeExpiresAt };
}

// ── Signing up ──────────────────────────────────────────────────────────────

export interface SignupInput {
    email: string;
    password: string;
    first_name?: string;
    last_name?: string;
    locale?: string;
}

function checkedNames(input: SignupInput) {
    const names: { first_name?: string; last_name?: string } = {};
    for (const [key, label, value] of [
        ['first_name', 'First name', input.first_name],
        ['last_name',  'Last name',  input.last_name],
    ] as const) {
        if (value === undefined) continue;
        const checked = checkName(value, label);
        if (!checked.ok) throw new AppError(400, checked.error!, 'VALIDATION_ERROR');
        names[key] = checked.value;
    }
    return names;
}

async function accountExists(email: string, client: Client = prisma): Promise<boolean> {
    // The same lookup sign-in uses: exact, then any case, for accounts stored before addresses
    // were lower-cased.
    const literal = email.replace(/[\\%_]/g, '\\$&');
    const [row] = await client.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE email = ${email} OR email ILIKE ${literal} LIMIT 1`;
    return Boolean(row);
}

/** Starts a sign-up: checks it as `/auth/register` did, then emails a code. No account yet. */
export async function startSignup(input: SignupInput) {
    // Ahead of the address lookup, as before: a weak password is refused whether or not the
    // address is taken, so the answer does not say which addresses have accounts.
    assertPasswordAcceptable(input.password);
    const email = normaliseEmail(input.email);
    if (await accountExists(email)) throw taken();
    const names = checkedNames(input);
    if (!canDeliverCodes()) throw unavailable();

    await clearStale();
    if (await sentLastHour(email) >= MAX_CODES_PER_ADDRESS_PER_HOUR) throw tooMany();

    const id = randomUUID();
    const token = newToken();
    const code = newCode();
    const codeExpiresAt = new Date(Date.now() + CODE_TTL_MS);
    const locale = mailLocale(input.locale);
    const password_hash = await bcrypt.hash(input.password, 12);

    await prisma.$executeRaw`
        INSERT INTO email_codes (id, purpose, email, token_hash, password_hash, first_name, last_name, locale, code_hash, code_expires_at)
        VALUES (${id}::uuid, 'signup', ${email}, ${tokenDigest(token)}, ${password_hash},
                ${names.first_name ?? null}, ${names.last_name ?? null}, ${locale},
                ${codeDigest(id, code)}, ${codeExpiresAt})`;

    if (!await deliverCode(email, code, locale)) {
        await prisma.$executeRaw`DELETE FROM email_codes WHERE id = ${id}::uuid`;
        throw unavailable();
    }
    return { pendingToken: token, email, codeExpiresAt };
}

async function pendingSignup(token: string, client: Client = prisma, lock = false): Promise<CodeRow | undefined> {
    if (!token || token.length > 128) return undefined;
    const since = new Date(Date.now() - PENDING_TTL_MS);
    const rows = lock
        ? await client.$queryRaw<CodeRow[]>`
            SELECT * FROM email_codes WHERE token_hash = ${tokenDigest(token)} AND purpose = 'signup' AND created_at > ${since}
            FOR UPDATE`
        : await client.$queryRaw<CodeRow[]>`
            SELECT * FROM email_codes WHERE token_hash = ${tokenDigest(token)} AND purpose = 'signup' AND created_at > ${since}`;
    return rows[0];
}

export async function resendSignup(token: string) {
    const row = await pendingSignup(token);
    if (!row) throw expiredSignup();
    const { codeExpiresAt } = await sendAgain(row);
    return { email: row.email, codeExpiresAt };
}

/**
 * Finishes a sign-up: the account is made, with its address confirmed. Answers the new account,
 * as `/auth/register` did.
 */
export async function confirmSignup(token: string, code: string) {
    let refusal: Check & { ok: false } | undefined;
    let rowId = '';

    const user = await prisma.$transaction(async tx => {
        const row = await pendingSignup(token, tx, true);
        if (!row) throw expiredSignup();
        rowId = row.id;

        const check = checkCode(row, code);
        if (!check.ok) { refusal = check; return null; }

        // Somebody finished a sign-up for this address first, or made the account another way
        // (Google) while this one waited. That account is theirs; this sign-up is over.
        if (await accountExists(row.email, tx)) {
            await tx.$executeRaw`DELETE FROM email_codes WHERE id = ${row.id}::uuid`;
            return 'taken' as const;
        }

        const created = await tx.users.create({
            data: {
                email: row.email,
                password_hash: row.password_hash,
                role: 'user',
                ...(row.first_name ? { first_name: row.first_name } : {}),
                ...(row.last_name ? { last_name: row.last_name } : {}),
            },
        });
        // The profile row: a database trigger may already have inserted it (see AuthRepository.create).
        await tx.profiles.upsert({
            where:  { id: created.id },
            update: { preferences: initialPreferences() },
            create: { id: created.id, email: created.email, preferences: initialPreferences() },
        });
        await markEmailVerified(created.id, tx);
        await tx.$executeRaw`DELETE FROM email_codes WHERE purpose = 'signup' AND email = ${row.email}`;
        return created;
    }).catch(err => {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return 'taken' as const;
        throw err;
    });

    if (refusal) {
        if (refusal.countAttempt) await countAttempt(rowId);
        throw refusal.error;
    }
    if (user === 'taken') throw taken();
    return user!;
}

// ── Confirming an account that already exists ──────────────────────────────

export async function startConfirmation(userId: string, locale?: string) {
    const [user] = await prisma.$queryRaw<{ email: string; verified: boolean }[]>`
        SELECT email, email_verified_at IS NOT NULL AS verified FROM users WHERE id = ${userId}::uuid`;
    if (!user || !isDeliverableEmail(user.email)) {
        throw new AppError(400, 'This account has no email address to confirm.', 'NO_EMAIL');
    }
    if (user.verified) return { alreadyConfirmed: true as const };

    const [current] = await prisma.$queryRaw<CodeRow[]>`
        SELECT * FROM email_codes WHERE user_id = ${userId}::uuid AND purpose = 'confirm' AND email = ${user.email}
        ORDER BY created_at DESC LIMIT 1`;
    if (current) {
        const { codeExpiresAt } = await sendAgain(current);
        return { email: user.email, codeExpiresAt };
    }

    if (!canDeliverCodes()) throw unavailable();
    await clearStale();
    if (await sentLastHour(user.email) >= MAX_CODES_PER_ADDRESS_PER_HOUR) throw tooMany();

    const id = randomUUID();
    const code = newCode();
    const codeExpiresAt = new Date(Date.now() + CODE_TTL_MS);
    const mail = mailLocale(locale);
    await prisma.$executeRaw`
        INSERT INTO email_codes (id, purpose, email, user_id, locale, code_hash, code_expires_at)
        VALUES (${id}::uuid, 'confirm', ${user.email}, ${userId}::uuid, ${mail}, ${codeDigest(id, code)}, ${codeExpiresAt})`;
    if (!await deliverCode(user.email, code, mail)) {
        await prisma.$executeRaw`DELETE FROM email_codes WHERE id = ${id}::uuid`;
        throw unavailable();
    }
    return { email: user.email, codeExpiresAt };
}

export async function confirmAddress(userId: string, code: string): Promise<void> {
    let refusal: Check & { ok: false } | undefined;
    let rowId = '';

    await prisma.$transaction(async tx => {
        // The code proves the address it was sent to, so it confirms only while that is still the
        // account's address.
        const [row] = await tx.$queryRaw<CodeRow[]>`
            SELECT c.* FROM email_codes c JOIN users u ON u.id = c.user_id AND u.email = c.email
            WHERE c.user_id = ${userId}::uuid AND c.purpose = 'confirm'
            ORDER BY c.created_at DESC LIMIT 1
            FOR UPDATE OF c`;
        if (!row) throw new AppError(400, 'Send a code first.', 'CODE_EXPIRED');
        rowId = row.id;
        const check = checkCode(row, code);
        if (!check.ok) { refusal = check; return; }
        await markEmailVerified(userId, tx);
        await tx.$executeRaw`DELETE FROM email_codes WHERE user_id = ${userId}::uuid AND purpose = 'confirm'`;
    });

    if (refusal) {
        if (refusal.countAttempt) await countAttempt(rowId);
        throw refusal.error;
    }
}

// ── Google ──────────────────────────────────────────────────────────────────

/**
 * Called on every Google sign-in, after the account is found or made.
 *
 * A verified Google address proves the person signing in owns the account's address. If that
 * address had not been proved before, then whatever was set on the account without proof is not
 * known to be theirs: a password, its sessions, a SHOPRO link, a reset in flight. All of it ends,
 * and the address is confirmed. The person keeps the account, its trips and bookings, and can set
 * a password again by resetting it.
 *
 * A Google address Google itself has not verified proves nothing. It may still sign in to an
 * account that has no password, as before, but not to one whose password somebody else may hold.
 */
export async function secureGoogleSignIn(
    user: { id: string; password_hash: string | null },
    googleVerified: boolean,
): Promise<{ passwordCleared: boolean }> {
    if (await isEmailVerified(user.id)) return { passwordCleared: false };

    if (!googleVerified) {
        if (user.password_hash) {
            throw new AppError(403, 'That Google account has no verified email', 'EMAIL_UNVERIFIED');
        }
        return { passwordCleared: false };
    }

    const cleared = await prisma.$transaction(async tx => {
        const links = await tx.$executeRaw`DELETE FROM identity_links WHERE user_id = ${user.id}::uuid`;
        await tx.$executeRaw`DELETE FROM password_reset_tokens WHERE user_id = ${user.id}::uuid`;
        await tx.$executeRaw`DELETE FROM email_codes WHERE user_id = ${user.id}::uuid`;
        const password = user.password_hash
            ? await tx.$executeRaw`UPDATE users SET password_hash = NULL, updated_at = now() WHERE id = ${user.id}::uuid`
            : 0;
        await markEmailVerified(user.id, tx);
        return { password: password > 0, links: links > 0 };
    });

    // Revoked as of now, so the session this sign-in is about to open (in the same second)
    // survives, and every one opened before it does not.
    if (cleared.password || cleared.links) await revokeSessions(user.id);
    return { passwordCleared: cleared.password };
}
