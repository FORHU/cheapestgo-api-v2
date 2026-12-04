/**
 * Asking the CDN for a card-sized image.
 *
 * The ETG card mapping carried `url.replace('{size}', '640x400')`, which looked like a downsize
 * and was not: `etgDump.ts` resolves `{size}` to `1024x768` on the way into the database, so by
 * the time a card is built there is no placeholder left to match. Measured against the live API
 * on 2026-12-04, a Seoul search returned 255 hotels and every one of the 244 image URLs in the
 * payload read `/t/1024x768/` — 263 KB a card, from a CDN in Dubai, to fill a thumbnail.
 *
 * The sizes asserted here are the ones that answered 200 when measured. `480x320` answered 400,
 * which is why the size is a constant and not a parameter.
 */

import { describe, it, expect } from 'vitest';
import { cardImage } from '@/lib/hotels/search';

const STORED = 'https://cdn.worldota.net/t/1024x768/content/47/e9/47e930e9760a365bd0002ecc85d11290067847f7.JPEG';

describe('cardImage', () => {
    it('asks for the card size instead of the gallery original', () => {
        expect(cardImage(STORED)).toBe(
            'https://cdn.worldota.net/t/640x400/content/47/e9/47e930e9760a365bd0002ecc85d11290067847f7.JPEG',
        );
    });

    it('still resolves the placeholder, for rows written before the dump', () => {
        const raw = 'https://cdn.worldota.net/t/{size}/content/50/36/503609e36b2f34d556c1057e1ef82103a7abae49.JPEG';
        expect(cardImage(raw)).toContain('/t/640x400/');
        expect(cardImage(raw)).not.toContain('{size}');
    });

    it('rewrites the other presets the dump could have written', () => {
        for (const size of ['240x240', 'x500', 'x220', '640x400']) {
            expect(cardImage(STORED.replace('1024x768', size))).toContain('/t/640x400/');
        }
    });

    it('leaves another supplier alone', () => {
        // TGX hands over `medias[].url` whole, with no size segment to rewrite. Touching one
        // would produce a URL that supplier never served.
        const tgx = 'https://photos.hotelbeds.com/giata/bigger/00/001234/001234a_hb_a_001.jpg';
        expect(cardImage(tgx)).toBe(tgx);
    });

    it('answers an absent image with an empty string, not a crash', () => {
        // `image` is a non-null string on the wire and the card prints it directly.
        expect(cardImage(undefined)).toBe('');
        expect(cardImage(null)).toBe('');
        expect(cardImage('')).toBe('');
        expect(cardImage(42)).toBe('');
    });

    it('rewrites only the size segment, not a path that looks like one', () => {
        // The content hash is hex and can carry digits either side of an x; only `/t/<size>/`
        // is the size.
        const odd = 'https://cdn.worldota.net/t/1024x768/content/12/x9/12x9000000000000000000000000000000000000.JPEG';
        expect(cardImage(odd)).toBe(
            'https://cdn.worldota.net/t/640x400/content/12/x9/12x9000000000000000000000000000000000000.JPEG',
        );
    });
});
