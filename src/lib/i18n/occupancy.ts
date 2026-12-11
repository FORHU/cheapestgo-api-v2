import type { Translate } from './t';

export function guestCount(t: Translate, adults: number, children: number): string {
    const adultText = t(adults === 1 ? 'common.adultsOne' : 'common.adults', { count: adults });
    if (!children) return adultText;
    const childText = t(children === 1 ? 'common.childOne' : 'common.children', { count: children });
    return `${adultText}, ${childText}`;
}
