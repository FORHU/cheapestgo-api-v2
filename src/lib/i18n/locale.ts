/**
 * The languages a customer can be reading, and how to accept one from a request.
 *
 * The set is app-v2's — `src/i18n/routing.ts` defines `en | ko | ja | zh` and will grow there
 * first — so this mirrors it rather than owning it. Mirrored and not shared because the two
 * repos deploy separately: a locale added to the storefront must not break a booking here
 * before this is updated, which is exactly why an unknown value is dropped rather than rejected.
 *
 * Dropping is deliberate. A locale arrives on the same call that takes someone's money. Refusing
 * a booking because the storefront shipped a new language first would be the wrong trade by a
 * wide margin: an untranslated email is a disappointment, a failed checkout is lost revenue and
 * a support ticket.
 */

export const LOCALES = ['en', 'ko', 'ja', 'zh'] as const;
export type Locale = (typeof LOCALES)[number];

/**
 * The locale to record for a booking, or null when there is nothing trustworthy to record.
 *
 * Null rather than `'en'`: "we did not capture a language" and "they were reading English" are
 * different facts, and collapsing them makes it impossible to tell later how much of the back
 * catalogue is genuinely English-speaking. Documents fall back to English for both.
 *
 * Accepts a region suffix (`ko-KR`) by taking the language subtag, because `Accept-Language`
 * and some clients send one even where the path does not.
 */
export function normaliseLocale(value: unknown): Locale | null {
    if (typeof value !== 'string') return null;
    const tag = value.trim().toLowerCase().split(/[-_]/)[0];
    return (LOCALES as readonly string[]).includes(tag) ? (tag as Locale) : null;
}
