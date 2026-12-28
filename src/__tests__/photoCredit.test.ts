import { describe, it, expect } from 'vitest';
import { creditFromGoogle, creditFromWikimedia } from '@/lib/photos/credit';

/** Who took a photo, lifted out of the HTML its source sends, as plain data. */

describe('creditFromGoogle', () => {
    it('takes the name and the contributor link out of the anchor', () => {
        expect(creditFromGoogle(['<a href="https://maps.google.com/maps/contrib/1059">Ana &amp; Ben</a>'])).toEqual({
            name: 'Ana & Ben', url: 'https://maps.google.com/maps/contrib/1059', source: 'google', license: null,
        });
    });

    it('keeps the name but drops a link that is not Google https', () => {
        expect(creditFromGoogle(['<a href="javascript:alert(1)">Ana</a>'])?.url).toBeNull();
        expect(creditFromGoogle(['<a href="http://maps.google.com/x">Ana</a>'])?.url).toBeNull();
        expect(creditFromGoogle(['<a href="https://google.com.evil.example/x">Ana</a>'])?.url).toBeNull();
        expect(creditFromGoogle(['Ana'])).toEqual({ name: 'Ana', url: null, source: 'google', license: null });
    });

    it('is nothing when there is no attribution', () => {
        expect(creditFromGoogle(undefined)).toBeNull();
        expect(creditFromGoogle([])).toBeNull();
        expect(creditFromGoogle(['<a href="https://maps.google.com"></a>'])).toBeNull();
    });
});

describe('creditFromWikimedia', () => {
    it('names the artist and the licence, linking the file page', () => {
        expect(creditFromWikimedia(
            { Artist: { value: '<a href="//commons.wikimedia.org/wiki/User:Jo">Jo Cruz</a>' }, LicenseShortName: { value: 'CC BY-SA 4.0' } },
            'https://commons.wikimedia.org/wiki/File:Clark.jpg',
        )).toEqual({ name: 'Jo Cruz', url: 'https://commons.wikimedia.org/wiki/File:Clark.jpg', source: 'wikimedia', license: 'CC BY-SA 4.0' });
    });

    it('falls back to Commons when only the licence is known, and is nothing with neither', () => {
        expect(creditFromWikimedia({ LicenseShortName: { value: 'Public domain' } }, undefined)?.name).toBe('Wikimedia Commons');
        expect(creditFromWikimedia({}, undefined)).toBeNull();
    });
});
