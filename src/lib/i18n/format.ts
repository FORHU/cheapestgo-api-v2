import { normaliseLocale } from './locale';

const REGIONAL_TAGS = { ko: 'ko-KR', ja: 'ja-JP', zh: 'zh-CN' } as const;

export function intlTag(locale?: string | null, english = 'en-US'): string {
    const language = normaliseLocale(locale);
    return language && language !== 'en' ? REGIONAL_TAGS[language] : english;
}

export function formatMoney(amount: number, currency: string, locale?: string | null): string {
    const code = (currency || 'PHP').toUpperCase();
    try {
        const parts = new Intl.NumberFormat(intlTag(locale), { style: 'currency', currency: code }).formatToParts(amount);
        const symbol = parts.find(part => part.type === 'currency')?.value;
        const shown = parts.map(part => part.value).join('');
        return symbol && ['$', '¥', '￥', '₩', '￦', '£', 'kr'].includes(symbol) ? `${shown} ${code}` : shown;
    } catch {
        return `${code} ${amount.toFixed(2)}`;
    }
}

export function formatDeadline(date: Date, locale?: string | null): string {
    return new Intl.DateTimeFormat(intlTag(locale, 'en-GB'), {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
        timeZone: 'UTC', timeZoneName: 'short',
    }).format(date);
}

// Property times are local wall-clock values. Keep supplier prose and legacy English display verbatim.
export function formatPropertyTime(value: string, locale?: string | null): string {
    const language = normaliseLocale(locale);
    const match = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(value);
    if (!language || language === 'en' || !match) return value;
    return new Intl.DateTimeFormat(intlTag(language), {
        hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
    }).format(Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2])));
}
