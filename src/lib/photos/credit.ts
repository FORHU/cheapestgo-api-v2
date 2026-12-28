/**
 * Who took a photo we show, so the page can credit them beside it.
 *
 * Google's Places terms require a Places photo to be shown with its author attributions, and most
 * Wikimedia Commons photos are licensed on condition that the author and licence are named. Both
 * arrive as fragments of HTML written for a page to paste in; this lifts the name and the link out
 * as plain data, so no client ever renders someone else's markup.
 */
export interface PhotoCredit {
    /** The photographer, as the source names them. */
    name:    string;
    /** Their page at the source (a Google Maps contributor page, a Commons file page), when safe. */
    url:     string | null;
    source:  'google' | 'wikimedia';
    /** The licence, for Commons photos ("CC BY-SA 4.0"). */
    license: string | null;
}

const MAX_NAME = 120;

/** Text with tags and entities taken out, on one line. */
function plainText(html: string): string {
    return html
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_NAME);
}

/** An https link on one of the allowed hosts (or a subdomain of one), else null. */
function safeLink(href: string | undefined, hosts: string[]): string | null {
    if (!href) return null;
    try {
        const url = new URL(href.replace(/&amp;/g, '&'), 'https://invalid.example');
        if (url.protocol !== 'https:') return null;
        const host = url.hostname.toLowerCase();
        return hosts.some((h) => host === h || host.endsWith(`.${h}`)) ? url.toString() : null;
    } catch {
        return null;
    }
}

/** Google's `html_attributions` for a photo: `['<a href="https://maps.google.com/maps/contrib/…">Ana</a>']`. */
export function creditFromGoogle(attributions: unknown): PhotoCredit | null {
    if (!Array.isArray(attributions) || typeof attributions[0] !== 'string') return null;
    const html = attributions[0];
    const name = plainText(html);
    if (!name) return null;
    const href = /href\s*=\s*"([^"]*)"/i.exec(html)?.[1] ?? /href\s*=\s*'([^']*)'/i.exec(html)?.[1];
    return { name, url: safeLink(href, ['google.com']), source: 'google', license: null };
}

/** A Commons file's `extmetadata` (Artist, LicenseShortName) and its description page. */
export function creditFromWikimedia(
    meta: { Artist?: { value?: unknown }; LicenseShortName?: { value?: unknown } } | undefined,
    descriptionUrl: string | undefined,
): PhotoCredit | null {
    const artist = typeof meta?.Artist?.value === 'string' ? plainText(meta.Artist.value) : '';
    const license = typeof meta?.LicenseShortName?.value === 'string' ? plainText(meta.LicenseShortName.value) : '';
    if (!artist && !license) return null;
    return {
        name:    artist || 'Wikimedia Commons',
        url:     safeLink(descriptionUrl, ['wikimedia.org', 'wikipedia.org']),
        source:  'wikimedia',
        license: license || null,
    };
}
