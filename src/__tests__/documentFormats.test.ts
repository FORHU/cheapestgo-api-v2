import { describe, expect, it } from 'vitest';
import { formatMoney, formatPropertyTime } from '@/lib/i18n/format';
import { policyEmailText } from '@/lib/email/policyText';

describe('formatting a booking document', () => {
    it('disambiguates a bare dollar once and keeps the peso symbol', () => {
        expect(formatMoney(313.19, 'USD', 'en')).toBe('$313.19 USD');
        expect(formatMoney(313.19, 'USD', 'ko-KR')).toBe('US$313.19');
        expect(formatMoney(313.19, 'PHP', 'en')).toBe('₱313.19');
        expect(formatMoney(313.19, 'USD', 'unknown')).toBe('$313.19 USD');
    });

    it('formats property wall times for CJK readers without shifting the hour', () => {
        expect(formatPropertyTime('15:00', 'en')).toBe('15:00');
        expect(formatPropertyTime('15:00', 'zh')).toBe(new Intl.DateTimeFormat('zh-CN', {
            hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
        }).format(Date.UTC(2000, 0, 1, 15)));
        expect(formatPropertyTime('By appointment', 'ja')).toBe('By appointment');
    });

    it('states the hour and timezone of a deadline three hours away in English and Korean', () => {
        const now = new Date('2026-12-11T13:00:00Z');
        const terms = { policyType: 'tiered' as const, freeCancelDeadline: new Date(now.getTime() + 3 * 3_600_000) };
        expect(policyEmailText(terms, 'en')).toMatch(/free to cancel until .*11 Dec 2026.*16:00.*(?:UTC|GMT)/);
        expect(policyEmailText(terms, 'ko')).toMatch(/2026.*12.*11.*(?:4:00|04:00|16:00).*(?:UTC|GMT).*무료로 취소/);
    });
});
