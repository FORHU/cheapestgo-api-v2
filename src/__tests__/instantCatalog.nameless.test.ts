import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoisted: vi.mock is lifted above the file, so the spy has to be created with it.
const db = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ prisma: { hotel_content: { findMany: db.findMany } } }));
vi.mock('@/lib/maintenance', () => ({ staysUnderMaintenance: vi.fn().mockResolvedValue(false) }));

import { getInstantHotelCatalog } from '@/lib/hotels/search';

/**
 * `hotel_content` holds rows that exist and say nothing.
 *
 * `four_chain_view_hotel` was one, found live on 2026-12-04: a null name, a null address, no
 * images, lat/lng 0,0. The catalog's mapping printed `hotel_id` where the name goes, so the
 * slug itself reached a traveller as a hotel's name — and the property page behind it had
 * nothing to draw, so every section hid itself and the page rendered as a blank screen
 * carrying the amenity chips and an FAQ asking "Does  have parking?".
 *
 * Most branches of the catalog require an image, which hides this for them. `hotelCode` — a
 * property named outright — does not, and that is exactly where a bare row gets through.
 */
describe('the instant catalog will not offer a hotel it cannot name', () => {
    const NAMED   = { hotel_id: 'h-real',  name: 'Shilla Stay', lat: 1.30, lng: 103.85, city: 'Singapore', country: 'SG', images: ['a.jpg'] };
    const NAMELESS = { hotel_id: 'four_chain_view_hotel', name: null, lat: 0, lng: 0, city: null, country: '', images: [] };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    it('drops a row whose name is null', async () => {
        db.findMany.mockResolvedValue([NAMED, NAMELESS]);
        const out = await getInstantHotelCatalog({ cityName: 'Singapore', countryCode: 'SG' } as any);

        expect(out.map(h => h.id)).toEqual(['h-real']);
    });

    /** The slug used to be printed as the name, which is how it read as a real hotel. */
    it('never prints an id where a name belongs', async () => {
        db.findMany.mockResolvedValue([NAMELESS]);
        const out = await getInstantHotelCatalog({ cityName: 'Singapore', countryCode: 'SG' } as any);

        expect(out).toHaveLength(0);
        expect(JSON.stringify(out)).not.toContain('four_chain_view_hotel');
    });

    /** A name of nothing but spaces is no name either. */
    it('drops a row whose name is blank', async () => {
        db.findMany.mockResolvedValue([{ ...NAMED, name: '   ' }]);
        const out = await getInstantHotelCatalog({ cityName: 'Singapore', countryCode: 'SG' } as any);

        expect(out).toHaveLength(0);
    });

    /** Naming a property outright is the one branch with no image filter to hide behind. */
    it('drops it on a hotelCode lookup too', async () => {
        db.findMany.mockResolvedValue([NAMELESS]);
        const out = await getInstantHotelCatalog({ hotelCode: 'four_chain_view_hotel' } as any);

        expect(out).toHaveLength(0);
    });

    it('still returns a hotel it can name', async () => {
        db.findMany.mockResolvedValue([NAMED]);
        const out = await getInstantHotelCatalog({ cityName: 'Singapore', countryCode: 'SG' } as any);

        expect(out).toHaveLength(1);
        expect(out[0].name).toBe('Shilla Stay');
    });
});
