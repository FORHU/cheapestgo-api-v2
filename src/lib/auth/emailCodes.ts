import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { config } from '@/config';
import { currentBrandName, fromNoReply } from '@/lib/brand';
import { mailConfigured, mailTransport, sendMail } from '@/lib/email/mailer';
import { logger } from '@/lib/logger';

/**
 * The six-digit codes that prove a person receives mail at an address
 * (src/services/emailConfirmation.service.ts).
 *
 * A code is stored only as an HMAC under the server's secret, keyed to its own row, so a leaked
 * row cannot be tried offline against all million codes, and a code from one row is worthless
 * on another.
 */

/** How long one code works. */
export const CODE_TTL_MS = 15 * 60_000;
/** Wrong codes one row takes before it has to be sent again. */
export const MAX_ATTEMPTS = 5;
/** Emails one row may send, the first included. */
export const MAX_SENDS = 5;
/** The wait between two sends of one row. */
export const RESEND_COOLDOWN_MS = 60_000;
/**
 * Codes one address may be sent in an hour, across every sign-up and confirmation for it, so the
 * form cannot be used to fill a stranger's inbox.
 */
export const MAX_CODES_PER_ADDRESS_PER_HOUR = 8;
/** How long an unfinished sign-up is kept before it is cleared. */
export const PENDING_TTL_MS = 24 * 60 * 60_000;

export const newCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');
export const newToken = (): string => randomBytes(32).toString('base64url');
export const tokenDigest = (token: string): string => createHash('sha256').update(token).digest('hex');
export const codeDigest = (rowId: string, code: string): string =>
    createHmac('sha256', config.JWT_SECRET).update(`email-code:${rowId}:${code}`).digest('hex');

export function codeMatches(rowId: string, code: string, stored: string): boolean {
    const a = Buffer.from(codeDigest(rowId, code), 'hex');
    const b = Buffer.from(stored, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
}

type Locale = 'en' | 'ko' | 'ja' | 'zh';

export function mailLocale(raw: unknown): Locale {
    const tag = typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 2) : '';
    return tag === 'ko' || tag === 'ja' || tag === 'zh' ? tag : 'en';
}

const WORDS: Record<Locale, { subject: (brand: string) => string; lead: (brand: string) => string; expiry: string; ignore: string }> = {
    en: {
        subject: brand => `Your ${brand} code`,
        lead:    brand => `Enter this code on ${brand} to confirm your email address:`,
        expiry:  'The code works for 15 minutes.',
        ignore:  "If you didn't ask for it, you can ignore this email. Nothing changes without the code.",
    },
    ko: {
        subject: brand => `${brand} 인증 코드`,
        lead:    brand => `이메일 주소를 확인하려면 ${brand}에서 아래 코드를 입력하세요.`,
        expiry:  '코드는 15분 동안 유효합니다.',
        ignore:  '요청하지 않으셨다면 이 이메일은 무시하셔도 됩니다. 코드 없이는 아무것도 바뀌지 않습니다.',
    },
    ja: {
        subject: brand => `${brand} 確認コード`,
        lead:    brand => `メールアドレスを確認するため、${brand} で次のコードを入力してください。`,
        expiry:  'コードの有効期限は15分です。',
        ignore:  'お心当たりがない場合は、このメールを無視してください。コードがなければ何も変更されません。',
    },
    zh: {
        subject: brand => `您的 ${brand} 验证码`,
        lead:    brand => `请在 ${brand} 输入以下验证码以确认您的邮箱地址:`,
        expiry:  '验证码 15 分钟内有效。',
        ignore:  '如果这不是您本人的操作,请忽略此邮件。没有验证码,任何内容都不会改变。',
    },
};

export function codeMessage(code: string, locale: Locale) {
    const brand = currentBrandName();
    const w = WORDS[locale];
    const html = `<p>${w.lead(brand)}</p>`
        + `<p style="font-size:28px;font-weight:700;letter-spacing:6px;font-family:monospace">${code}</p>`
        + `<p>${w.expiry}</p><p style="color:#64748b">${w.ignore}</p>`;
    return { subject: w.subject(brand), html };
}

/**
 * Whether this process can deliver a code at all. With the `log` transport nothing is sent, so a
 * code could never be entered; outside production the code is written to the log instead, so a
 * developer's machine can still sign up.
 */
export function canDeliverCodes(): boolean {
    if (mailTransport() === 'log') return config.NODE_ENV !== 'production';
    return mailConfigured();
}

/** Sends one code. Resolves whether it went. */
export async function deliverCode(to: string, code: string, locale: Locale): Promise<boolean> {
    if (mailTransport() === 'log') {
        if (config.NODE_ENV === 'production') return false;
        logger.info(`[email-code] transport=log, code for ${to}: ${code}`);
        return true;
    }
    const message = codeMessage(code, locale);
    const sent = await sendMail({ from: fromNoReply(), to, ...message });
    if (!sent.ok) logger.error('[email-code] send failed', { error: sent.error });
    return sent.ok;
}
