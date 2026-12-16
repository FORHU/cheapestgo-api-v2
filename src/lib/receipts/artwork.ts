import { join } from 'node:path';
import { canonicalBrandName } from '@/lib/brand';
import { escapeHtml } from '@/lib/html';

export function receiptBrand(source?: string | null) {
    const name = canonicalBrandName(source?.trim() || process.env.BRAND_NAME || process.env.NEXT_PUBLIC_BRAND_NAME);
    return name.toLowerCase() === 'airanggo' ? 'AirangGo' : 'CheapestGo';
}

export function receiptSite(source?: string | null) {
    const brand = receiptBrand(source);
    const configured = process.env.SITE_URL;
    if (brand === receiptBrand() && configured && !/localhost|127\.0\.0\.1/.test(configured)) {
        return configured.replace(/\/$/, '');
    }
    return `https://${brand.toLowerCase()}.com`;
}

export function receiptLogo(source?: string | null) {
    const brand = receiptBrand(source);
    const slug = brand.toLowerCase();
    return {
        brand,
        url: `https://${slug}.com/images/brand/${slug}-wordmark-light.png`,
        file: join(process.cwd(), 'data', 'receipts', `${slug}.png`),
        width: brand === 'AirangGo' ? 144 : 177,
    };
}

export function receiptLogoHtml(source?: string | null) {
    const { brand, url, width } = receiptLogo(source);
    return `<img src="${url}" alt="${escapeHtml(brand)}" width="${width}" height="32" style="display:block;width:${width}px;max-width:100%;height:auto;border:0;">`;
}

export function hotelPhotoUrl(raw: unknown): string | null {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
        const url = new URL(raw.replace('{size}', '640x400'));
        if (url.protocol !== 'https:' || url.username || url.password) return null;
        if (url.hostname === 'cdn.worldota.net') url.pathname = url.pathname.replace(/\/t\/(?:\d+x\d+|x\d+|\d+x)\//, '/t/640x400/');
        return url.href;
    } catch { return null; }
}

export function airlineLogoUrl(airline: string | null | undefined, flightNumber?: string | null) {
    const carrier = airline?.trim().toUpperCase() ?? '';
    const code = /^[A-Z0-9]{2}$/.test(carrier) ? carrier : flightNumber?.trim().toUpperCase().match(/^([A-Z0-9]{2})\s*\d+$/)?.[1];
    return code && /[A-Z]/.test(code) ? `https://pics.avs.io/200/200/${code}.png` : null;
}
