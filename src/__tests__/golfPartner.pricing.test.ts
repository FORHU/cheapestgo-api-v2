import { describe, it, expect } from 'vitest';
import { partnerPrice } from '@/lib/golf/partner/pricing';
import { partnerTeeTime } from './golfPartner.fixtures';

/**
 * What a party pays the partner (spec §6.8): the dearest tier, plus each required add-on paid online
 * (a shared one by its share), plus the odd player's surcharge; what is paid at the course is listed,
 * not added. No fee of ours.
 */

describe('partnerPrice', () => {
    it('is the tier alone when the cart is in it, with the caddie paid at the course listed apart', () => {
        expect(partnerPrice(partnerTeeTime(), 2, 'MYR')).toEqual({
            perPlayer: 230, partyTotal: 460, priceGroups: [],
            payAtCourse: [{ label: 'Caddy', amount: 90, sharedBy: 2 }],
        });
    });

    it("adds the odd player's surcharge for an odd-sized party", () => {
        expect(partnerPrice(partnerTeeTime(), 3, 'MYR').partyTotal).toBe(790);
        expect(partnerPrice(partnerTeeTime(), 1, 'MYR').partyTotal).toBe(330);
        expect(partnerPrice(partnerTeeTime({ oddPlayerSurcharge: null }), 3, 'MYR').partyTotal).toBe(690);
    });

    it('adds each required add-on paid online, per player', () => {
        const teeTime = partnerTeeTime({
            tiers: [{ label: 'Green Fee', amount: 3400 }],
            addOns: [
                { label: 'Golf Cart', payment: 'online', required: true, amount: 700, sharedBy: 1 },
                { label: 'Caddy', payment: 'online', required: true, amount: 350, sharedBy: 1 },
            ],
            oddPlayerSurcharge: null,
        });
        expect(partnerPrice(teeTime, 2, 'THB')).toMatchObject({ perPlayer: 4450, partyTotal: 8900, payAtCourse: [] });
    });

    it('counts a shared online add-on by its share', () => {
        const teeTime = partnerTeeTime({
            addOns: [{ label: 'Buggy', payment: 'online', required: true, amount: 200, sharedBy: 2 }],
            oddPlayerSurcharge: 100,
        });
        expect(partnerPrice(teeTime, 3, 'MYR')).toMatchObject({ perPlayer: 330, partyTotal: 1090 });
    });

    it('leaves out optional add-ons, and what costs nothing at the course', () => {
        const teeTime = partnerTeeTime({
            addOns: [
                { label: 'Range balls', payment: 'online', required: false, amount: 30, sharedBy: 1 },
                { label: 'Locker', payment: 'at_course', required: true, amount: 0, sharedBy: 1 },
            ],
        });
        expect(partnerPrice(teeTime, 2, 'MYR')).toMatchObject({ perPlayer: 230, payAtCourse: [] });
    });

    it("quotes the dearest of several prices — a visitor's — and lists them all", () => {
        const teeTime = partnerTeeTime({
            tiers: [{ label: 'Resident', amount: 3000 }, { label: 'Visitor', amount: 3400 }],
            addOns: [{ label: 'Golf Cart', payment: 'online', required: true, amount: 700, sharedBy: 1 }],
        });
        expect(partnerPrice(teeTime, 2, 'THB')).toMatchObject({
            perPlayer: 4100,
            priceGroups: [{ label: 'Resident', perPlayer: 3700 }, { label: 'Visitor', perPlayer: 4100 }],
        });
    });

    it("rounds to the currency's own unit", () => {
        const teeTime = partnerTeeTime({
            tiers: [{ label: 'Green Fee', amount: 2200000 }],
            addOns: [{ label: 'Buggy', payment: 'online', required: true, amount: 333333, sharedBy: 2 }],
            oddPlayerSurcharge: null,
        });
        expect(partnerPrice(teeTime, 2, 'VND').perPlayer).toBe(2366667);
    });
});
