/**
 * Words for the documents a customer keeps, in the language they booked in.
 *
 * api-v2 had no translation mechanism at all: `templates.ts` and `InvoicePdfDocument.tsx` were
 * plain functions returning hardcoded English, so every confirmation, cancellation and receipt
 * went out in English whatever the reader or the brand — AirangGo's included.
 *
 * **Its own catalogue, not app-v2's.** The storefront has thousands of UI keys and uses
 * next-intl, which is React and client-side. Documents need about fifty words, and they render
 * from a PDF writer and from cron jobs with no request context. Sharing app-v2's files across
 * two independently deployed repos would couple their releases for no gain; this holds only
 * what a document says. The cost is that the same sentence can drift between a screen and an
 * email, which is why the keys here are named for documents rather than for pages.
 *
 * **Nothing throws, ever.** These render after money has moved. A missing language, a missing
 * key, or a malformed catalogue degrades to English and then to the key itself, because an
 * email with one odd word beats no email at all.
 */

import { LOCALES, normaliseLocale, type Locale } from '@/lib/i18n/locale';

import en from './documents/en.json';
import ko from './documents/ko.json';
import ja from './documents/ja.json';
import zh from './documents/zh.json';

type Catalogue = Record<string, string>;

const CATALOGUES: Record<Locale, Catalogue> = {
    en: en as Catalogue,
    ko: ko as Catalogue,
    ja: ja as Catalogue,
    zh: zh as Catalogue,
};

/** `{name}` only. No plurals or selects: a document that needs them wants a sentence per case. */
function interpolate(template: string, vars?: Record<string, string | number>): string {
    if (!vars) return template;
    return template.replace(/\{(\w+)\}/g, (whole, key) => (key in vars ? String(vars[key]) : whole));
}

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * The translator for one document.
 *
 * @param locale what the booking recorded; null, unknown and unrecognised all mean English.
 */
export function documentText(locale: string | null | undefined): Translate {
    const chosen = normaliseLocale(locale) ?? 'en';
    const primary = CATALOGUES[chosen] ?? CATALOGUES.en;

    return (key, vars) => {
        const text = primary[key] ?? CATALOGUES.en[key];
        if (text === undefined) {
            // Louder than a silent blank: a key that reaches a customer should be findable.
            console.error(`[i18n] no text for "${key}" in ${chosen} or en`);
            return key;
        }
        return interpolate(text, vars);
    };
}

/** Translate a known label or code, preserving unrecognised supplier values verbatim. */
export function documentValue(t: Translate, group: string, value: string): string {
    const key = `${group}.${value}`;
    return Object.prototype.hasOwnProperty.call(en, key) ? t(key) : value;
}

/** Every locale that has a document catalogue. Used by the completeness test. */
export const DOCUMENT_LOCALES = LOCALES;

/** Translate a whole, recognised room description without dropping a supplier's qualifiers. */
export function documentRoomName(locale: string | null | undefined, name: string): string {
    const language = normaliseLocale(locale);
    if (!language || language === 'en') return name;
    const key = 'room.' + name.trim().toLowerCase().replace(/\s+/g, ' ').replace(/ room$/, '');
    return Object.prototype.hasOwnProperty.call(en, key) ? documentText(language)(key) : name;
}
