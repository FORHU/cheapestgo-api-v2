/**
 * The translator behind the documents a customer keeps (#248).
 *
 * api-v2 had no translation mechanism at all, so every confirmation, cancellation and receipt
 * went out in English whatever the reader or the brand. What is pinned here is not the wording
 * — that will change — but the behaviour that has to hold when it is wrong: these render after
 * the money has moved, so nothing may throw, and a gap must degrade rather than blank out.
 */

import { describe, expect, it, vi } from 'vitest';
import { documentText, DOCUMENT_LOCALES } from '@/lib/i18n/t';
import en from '@/lib/i18n/documents/en.json';
import ko from '@/lib/i18n/documents/ko.json';
import ja from '@/lib/i18n/documents/ja.json';
import zh from '@/lib/i18n/documents/zh.json';

const CATALOGUES: Record<string, Record<string, string>> = { en, ko, ja, zh };

describe('the document translator', () => {
    it('answers in the booking\'s language', () => {
        expect(documentText('ko')('confirm.heading')).toBe('예약이 확정되었습니다');
        expect(documentText('ja')('confirm.heading')).toBe('ご予約が確定しました');
        expect(documentText('en')('confirm.heading')).toBe('Your booking is now confirmed');
    });

    it('falls back to English for a booking with no language recorded', () => {
        // Null is the common case: every booking taken before #247 shipped.
        for (const v of [null, undefined, '', 'de', 'not-a-locale']) {
            expect(documentText(v)('confirm.heading')).toBe(en['confirm.heading']);
        }
    });

    it('fills the placeholders, and leaves an unknown one alone rather than printing undefined', () => {
        expect(documentText('en')('subject.confirmed', { hotel: 'The Grand Mansion Menteng' }))
            .toBe('Booking Confirmed — The Grand Mansion Menteng');
        expect(documentText('en')('subject.confirmed', {})).toContain('{hotel}');
    });

    it('returns the key, loudly, rather than blanking the line', () => {
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(documentText('ko')('nope.not.a.key')).toBe('nope.not.a.key');
        expect(err).toHaveBeenCalled();
        err.mockRestore();
    });

    it('never throws, whatever it is handed', () => {
        for (const v of [null, undefined, 42, {}, [], 'ko']) {
            expect(() => documentText(v as never)('confirm.heading')).not.toThrow();
        }
    });

    // The failure this would otherwise catch only in production: a key added to English and
    // forgotten elsewhere renders English inside an otherwise Korean email.
    it('has every English key in every language', () => {
        const keys = Object.keys(en);
        for (const locale of DOCUMENT_LOCALES) {
            const missing = keys.filter((k) => !(k in CATALOGUES[locale]));
            expect(missing, `${locale} is missing ${missing.length} keys`).toEqual([]);
        }
    });

    it('has no key in another language that English does not have', () => {
        for (const locale of DOCUMENT_LOCALES) {
            const extra = Object.keys(CATALOGUES[locale]).filter((k) => !(k in en));
            expect(extra, `${locale} has keys English does not`).toEqual([]);
        }
    });

    it('keeps the same placeholders in every language', () => {
        const names = (s: string) => (s.match(/\{(\w+)\}/g) ?? []).sort().join(',');
        for (const [key, text] of Object.entries(en)) {
            for (const locale of DOCUMENT_LOCALES) {
                expect(names(CATALOGUES[locale][key] ?? ''), `${locale} "${key}" placeholders differ`)
                    .toBe(names(text));
            }
        }
    });
});
