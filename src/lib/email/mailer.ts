import { attempt } from '@/lib/observability/suppliers';
/**
 * The one place mail leaves the API.
 *
 * Every send — booking mail through `send.ts`, the password reset, the cron reports, the retry
 * job, the confirmation a traveller asks to be re-sent, the admin blast — comes here, so which
 * service carries it is one setting rather than seven copies of a `fetch`.
 *
 * `EMAIL_TRANSPORT` picks it:
 *  - `smtp`   — Nodemailer over a pooled SMTP connection. AWS SES in every deployed environment.
 *  - `log`    — written to the console, never sent.
 *
 * The Resend HTTP transport was removed on 2026-12-13 (#266). There is no second provider to
 * fall back to any more, which is the point: one provider, billed and managed with the rest of
 * the AWS estate. The cost is that an unconfigured `SMTP_HOST` has nowhere else to go — see
 * `mailConfigured`, and `send.ts`, which queues booking mail in `email_logs` rather than
 * dropping it.
 *
 * Neither function here throws: a caller learns what happened from the result, and mail is
 * never allowed to take a booking, a reset or a cron run down with it. Whether a failure is
 * logged, retried or answered with a 502 stays the caller's call.
 */

import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '@/config';
import { fromNoReply } from '@/lib/brand';
import { isDeliverableEmail } from '@/lib/users/accountEmail';

export type MailTransport = 'smtp' | 'log';

export interface MailAttachment {
    filename: string;
    /** Base64, as the PDF renderer hands it over. */
    content:  string;
}

export interface MailMessage {
    to:           string;
    subject:      string;
    html:         string;
    /** Defaults to the brand's no-reply address — `fromNoReply()`. */
    from?:        string;
    attachments?: MailAttachment[];
}

export type MailResult =
    | { ok: true;  id?: string }
    | { ok: false; error: string };

/**
 * Which transport this process sends with. `send.ts` layers its mock-provider default on top.
 *
 * Set `EMAIL_TRANSPORT` explicitly on every environment. The default here is a backstop, not a
 * choice — production ran on Resend for months because this line said `?? 'resend'` and no
 * container set the variable. `config.ts` warns at boot when it is unset in production.
 */
export function mailTransport(): MailTransport {
    return config.EMAIL_TRANSPORT ?? 'smtp';
}

/**
 * Can mail be sent at all? What every "is the key set" guard used to ask, asked of whichever
 * transport is in use. `log` always can — it has nowhere to fail to reach.
 */
export function mailConfigured(transport: MailTransport = mailTransport()): boolean {
    if (transport === 'log') return true;
    return Boolean(config.SMTP_HOST);
}

// ── SMTP ─────────────────────────────────────────────────────────────────────

let smtp: Transporter | null = null;

/**
 * One pooled transporter for the process, made on first use.
 *
 * Pooled because the cron reports, the retry job and the admin blast send in runs: a fresh TLS
 * handshake and AUTH per message is slow, and providers count connections as well as messages.
 * The rate limit is the pool's, across every caller, which is what a provider's limit is too.
 */
function smtpTransport(): Transporter {
    if (smtp) return smtp;
    const port = config.SMTP_PORT ?? 587;
    const rate = config.SMTP_RATE_PER_SECOND;
    smtp = nodemailer.createTransport({
        pool:           true,
        host:           config.SMTP_HOST,
        port,
        secure:         config.SMTP_SECURE ? config.SMTP_SECURE === 'true' : port === 465,
        auth:           config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASS ?? '' } : undefined,
        maxConnections: config.SMTP_MAX_CONNECTIONS ?? 5,
        ...(rate ? { rateDelta: 1000, rateLimit: rate } : {}),
    });
    return smtp;
}

/** For tests: drop the cached transporter so the next send builds one from the current config. */
export function resetMailTransportForTests(): void {
    smtp?.close();
    smtp = null;
}

async function sendSmtp(m: MailMessage & { from: string }): Promise<MailResult> {
    const report = attempt('smtp', 'send');
    try {
        const info = await smtpTransport().sendMail({
            from:        m.from,
            to:          m.to,
            subject:     m.subject,
            html:        m.html,
            attachments: m.attachments?.map(a => ({ filename: a.filename, content: a.content, encoding: 'base64' })),
        });
        // A server that takes the message for some recipients and refuses the rest still answers
        // without throwing. There is only ever one recipient here, so any refusal is the answer.
        report('attempt', 'smtp', info.rejected?.length ? 'failed' : 'success');
        if (info.rejected?.length) return { ok: false, error: `SMTP rejected ${String(info.rejected[0])}: ${info.response ?? ''}`.trim() };
        return { ok: true, id: info.messageId };
    } catch (err: any) {
        // `responseCode` is the server's — 550 no such mailbox, 421 try later, 535 bad login.
        report('attempt', 'smtp', err?.code === 'ETIMEDOUT' ? 'timeout' : 'failed', undefined, err?.responseCode);
        const code = err?.responseCode ? `${err.responseCode} ` : '';
        return { ok: false, error: `${code}${String(err?.message ?? err)}`.slice(0, 300) };
    }
}

// ── Sending ──────────────────────────────────────────────────────────────────

/** Sends one message. Resolves, never rejects. */
export async function sendMail(message: MailMessage): Promise<MailResult> {
    // An account with no email holds a reserved `.invalid` placeholder (lib/users/accountEmail):
    // refused here, once, so no caller can mail one by mistake.
    if (!isDeliverableEmail(message.to)) return { ok: false, error: 'no deliverable address' };

    const transport = mailTransport();
    const m = { ...message, from: message.from ?? fromNoReply() };

    if (transport === 'log') {
        console.info(`[mail] transport=log — not sending to ${m.to}: ${m.subject}`);
        return { ok: true };
    }
    if (!mailConfigured(transport)) return { ok: false, error: 'SMTP_HOST is not set' };
    return sendSmtp(m);
}

export interface BulkResult {
    sent:   number;
    failed: { to: string; error: string }[];
}

/**
 * The same message to many people, each as their own email (never one To: line with everyone
 * on it).
 *
 * SMTP has no batch call, so it is one send per recipient, `concurrency` at a time. The pool's
 * connection cap and `SMTP_RATE_PER_SECOND` throttle underneath that, so a provider's limit is
 * respected however many are in flight — and SES enforces one, so set the rate before a blast
 * to 2,000 people finds it.
 */
export async function sendBulk(
    recipients: string[],
    message: Omit<MailMessage, 'to'>,
    { concurrency = config.SMTP_MAX_CONNECTIONS ?? 5 }: { concurrency?: number } = {},
): Promise<BulkResult> {
    const result: BulkResult = { sent: 0, failed: [] };
    // Accounts with no email are not failures of a blast; they are not in it.
    recipients = recipients.filter(isDeliverableEmail);

    let next = 0;
    const worker = async () => {
        while (next < recipients.length) {
            const to = recipients[next++];
            const r = await sendMail({ ...message, to });
            if (r.ok) result.sent++;
            else result.failed.push({ to, error: r.error });
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, recipients.length)) }, worker));
    return result;
}
