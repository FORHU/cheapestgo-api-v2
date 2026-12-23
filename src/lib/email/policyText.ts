/**
 * The cancellation terms, in a sentence a guest can act on.
 *
 * Built from the snapshot the booking is actually held to (ADR-0023) rather than re-derived
 * from the raw supplier policy, so the email cannot promise something a later cancellation
 * will refuse. A rate that is free until a date says the date: "free cancellation" with no
 * deadline is the sentence that produced the complaints.
 *
 * **The deadline now carries a time.** It used to print only a date, so a window closing at
 * midnight tonight read as "free to cancel until 10 Dec 2026" — unreadable on 10 December, and
 * on 2026-12-10 that was the only sentence available to a guest with six hours left. The
 * timezone is named because the supplier's deadline is an instant, not a local date (#250).
 *
 * Translated through the document catalogue, so an AirangGo guest reading Korean is told in
 * Korean what money they can still get back (#249). These three sentences are the ones worth a
 * human translator: each is a statement about a refund, and a mistranslation is a dispute.
 */

import { documentText } from '@/lib/i18n/t';
import type { PolicySnapshotInput } from '@/lib/policies/snapshotFromPolicy';

/** Intl tags for the locales the catalogue covers. */
const INTL: Record<string, string> = { en: 'en-GB', ko: 'ko-KR', ja: 'ja-JP', zh: 'zh-CN' };

export function policyEmailText(
    terms: Pick<PolicySnapshotInput, 'policyType' | 'freeCancelDeadline'>,
    locale?: string | null,
): string {
    const t   = documentText(locale);
    const tag = INTL[locale && INTL[locale] ? locale : 'en'];

    const deadline = terms.freeCancelDeadline
        ? new Intl.DateTimeFormat(tag, {
            day: 'numeric', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', timeZoneName: 'short', timeZone: 'UTC',
        }).format(terms.freeCancelDeadline)
        : null;

    switch (terms.policyType) {
        case 'free_cancellation':
            return t('policy.free');
        case 'tiered':
            return deadline ? t('policy.tiered', { deadline }) : t('policy.tieredNoDate');
        case 'non_refundable':
        default:
            return t('policy.nonRefundable');
    }
}
