import { prisma } from '@/lib/prisma';
import { config } from '@/config';
import { canonicalBrandName } from '@/lib/brand';
import { sendMail } from '@/lib/email/mailer';
import { logger } from '@/lib/logger';

type Notice = { conversation_id: string; delivery_id: string; kind: 'reminder' | 'reply';
    reference: string; recipient: string | null; locale: string; active: boolean };

const copy = {
    en: ['Support replied to your request', 'Read the reply'],
    ko: ['고객지원에서 문의에 답변했습니다', '답변 보기'],
    ja: ['サポートから返信が届きました', '返信を読む'],
    zh: ['客服已回复您的咨询', '查看回复'],
};

export async function deliverCaseNotifications() {
    const brand = canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);
    const notices = await prisma.$queryRaw<Notice[]>`
        WITH batch AS (SELECT n.conversation_id,n.kind FROM support_case_notifications n
            JOIN support_conversations c ON c.id=n.conversation_id
            WHERE n.due_at<=now() AND CASE lower(coalesce(c.source_brand,''))
                WHEN 'airanggo' THEN 'AirangGo' WHEN 'geomeego' THEN 'AirangGo' ELSE 'CheapestGo' END=${brand}
            ORDER BY n.due_at LIMIT 15 FOR UPDATE OF n SKIP LOCKED),
        leased AS (UPDATE support_case_notifications n SET due_at=now()+interval '10 minutes'
            FROM batch b WHERE (n.conversation_id,n.kind)=(b.conversation_id,b.kind) RETURNING n.*)
        SELECT l.conversation_id,l.delivery_id,l.kind,c.reference,c.locale,
            CASE WHEN l.kind='reply' THEN traveler.email ELSE owner.email END AS recipient,
            (l.kind='reply' OR (c.status<>'resolved' AND c.next_update_at IS NOT NULL)) AS active
            FROM leased l JOIN support_conversations c ON c.id=l.conversation_id
            LEFT JOIN users traveler ON traveler.id=c.user_id LEFT JOIN users owner ON owner.id=c.assigned_admin_id`;
    for (const n of notices) {
        if (n.active && n.recipient) {
            const stillPending = await prisma.$queryRaw<{present:boolean}[]>`SELECT EXISTS(SELECT 1 FROM
                support_case_notifications WHERE delivery_id=${n.delivery_id}::uuid) AS present`;
            if (!stillPending[0]?.present) continue;
            const staff = n.kind === 'reminder';
            const lang = n.locale.split('-')[0] as keyof typeof copy;
            const [title, action] = staff ? ['Your support update is due', 'Open the support inbox'] : copy[lang] ?? copy.en;
            const url = staff ? new URL('/support', process.env.STAFF_SITE_URL || 'https://staff.cheapestgo.com') : new URL(['ko','ja','zh'].includes(lang) ? '/' + lang + '/help' : '/help', config.SITE_URL);
            url.searchParams.set(staff ? 'conversation' : 'supportCase', n.conversation_id);
            const safeRef = n.reference.replace(/[^A-Za-z0-9-]/g, '');
            const result = await sendMail({ to: n.recipient, subject: `${brand} · ${title} · ${safeRef}`,
                html: `<p>${title} · ${safeRef}</p><p><a href="${url.href}">${action}</a></p>` });
            if (!result.ok) continue;
        }
        await prisma.$executeRaw`DELETE FROM support_case_notifications WHERE delivery_id=${n.delivery_id}::uuid`;
    }
}

export function startCaseNotifications() {
    const tick = async () => {
        try { await deliverCaseNotifications(); }
        catch (error) { logger.warn('[support] case notification delivery failed', { error: String(error) }); }
        finally { setTimeout(tick, 60_000).unref(); }
    };
    void tick();
}
