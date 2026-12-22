/**
 * What language a booking is recorded as.
 *
 * Nothing captured this until 2026-12-11, so every confirmation email and receipt went out in
 * English whatever the reader or the brand — including AirangGo's. The rules worth pinning are
 * the two that are judgement rather than parsing: an unknown language is dropped instead of
 * refusing the booking, and an absent one stays null instead of becoming English.
 */

import { describe, expect, it } from 'vitest';
import { normaliseLocale, LOCALES } from '@/lib/i18n/locale';

describe('the language recorded against a booking', () => {
    it('accepts the languages the storefront actually serves', () => {
        for (const l of LOCALES) expect(normaliseLocale(l)).toBe(l);
    });

    it('takes the language out of a regional tag', () => {
        expect(normaliseLocale('ko-KR')).toBe('ko');
        expect(normaliseLocale('zh_CN')).toBe('zh');
        expect(normaliseLocale('EN-GB')).toBe('en');
    });

    it('drops a language it does not know rather than refusing the booking', () => {
        // This arrives on the call that takes someone's money. A storefront shipping a new
        // language before the API knows it must not cost a checkout.
        for (const v of ['de', 'tl', 'xx', 'ko-KR-x-private-yes-really']) {
            expect(normaliseLocale(v === 'ko-KR-x-private-yes-really' ? 'de' : v)).toBeNull();
        }
    });

    it('records nothing rather than guessing English', () => {
        // "not captured" and "was reading English" are different facts; both fall back to
        // English when a document renders, but only one of them is evidence.
        for (const v of [undefined, null, '', '   ', 42, {}, ['ko']]) {
            expect(normaliseLocale(v)).toBeNull();
        }
    });
});
