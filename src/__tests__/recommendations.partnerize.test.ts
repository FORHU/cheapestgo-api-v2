import { describe, it, expect } from 'vitest';
import { partnerizeLink } from '@/lib/recommendations/partnerize';

describe('partnerizeLink', () => {
    it('puts camref, then pubref, then the destination last, as Partnerize reads them', () => {
        expect(partnerizeLink('1100lAbc', 'grok_property', 'https://www.traveloka.com/en-id/airport-transfer'))
            .toBe('https://prf.hn/click/camref:1100lAbc/pubref:grok_property/destination:https%3A%2F%2Fwww.traveloka.com%2Fen-id%2Fairport-transfer');
    });

    it("encodes the destination so its query string reaches the partner, not Partnerize", () => {
        const destination = 'https://www.traveloka.com/en-id/activities/search?q=eSIM South Korea&x=1';
        const link = partnerizeLink('1100lAbc', 'grok_hotel_search', destination);
        expect(new URL(link).search).toBe('');
        expect(decodeURIComponent(link.split('/destination:')[1])).toBe(destination);
    });
});
