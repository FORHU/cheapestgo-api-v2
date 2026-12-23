import { roundToCurrency } from '@/lib/pricing';
import type { PartnerTeeTime } from '@/lib/golf/partner/types';

/** A party's price for a partner's tee time, in the course's currency. */
export interface PartnerPrice {
    perPlayer:   number;
    partyTotal:  number;
    /** Every tier, when there is more than one (residents and visitors). Empty otherwise. */
    priceGroups: { label: string; perPlayer: number }[];
    /** Required, paid at the course on the day: listed, never added. */
    payAtCourse: { label: string; amount: number; sharedBy: number | null }[];
}

/**
 * What a party pays the partner for a tee time (spec §6.8). Per player: the dearest tier — where
 * residents pay less, a visitor pays the most, and every tier is listed — plus each required add-on
 * paid online, a shared one (a cart for two) counting its share. The party pays that per player, plus
 * the course's surcharge for an odd-sized party's player alone on a shared cart. Included add-ons are in
 * the tier already; optional ones are the golfer's to add on the partner's site; those paid at the
 * course are listed. Nothing of ours is added: this is the partner's price.
 */
export function partnerPrice(teeTime: PartnerTeeTime, players: number, currency: string): PartnerPrice {
    const online = teeTime.addOns
        .filter((a) => a.required && a.payment === 'online')
        .reduce((sum, a) => sum + a.amount / a.sharedBy, 0);
    const perPlayer = roundToCurrency(Math.max(...teeTime.tiers.map((t) => t.amount)) + online, currency);
    const odd = players % 2 === 1 && teeTime.oddPlayerSurcharge ? teeTime.oddPlayerSurcharge : 0;
    return {
        perPlayer,
        partyTotal:  roundToCurrency(perPlayer * players + odd, currency),
        priceGroups: teeTime.tiers.length > 1
            ? teeTime.tiers.map((t) => ({ label: t.label, perPlayer: roundToCurrency(t.amount + online, currency) }))
            : [],
        payAtCourse: teeTime.addOns
            .filter((a) => a.required && a.payment === 'at_course' && a.amount > 0)
            .map((a) => ({ label: a.label, amount: a.amount, sharedBy: a.sharedBy > 1 ? a.sharedBy : null })),
    };
}
