import { config } from '@/config';
import { currentBrandName } from '@/lib/brand';
import { logger } from '@/lib/logger';
import { DeemplesProvider } from '@/lib/golf/partner/deemples';
import { MockGolfPartner } from '@/lib/golf/partner/mock';
import type { GolfPartnerProvider } from '@/lib/golf/partner/types';

/** One for the life of the process: it holds the pause after a refusal. */
let deemples: DeemplesProvider | null = null;
let warned = false;

function warnOnce(message: string): void {
    if (warned) return;
    warned = true;
    logger.warn(message);
}

/** An https address without its trailing slash; null for anything else. */
function httpsUrl(raw: string | undefined): string | null {
    if (!raw?.trim()) return null;
    try {
        const url = new URL(raw.trim());
        return url.protocol === 'https:' ? url.toString().replace(/\/+$/, '') : null;
    } catch {
        return null;
    }
}

/**
 * Where partner courses come from, or null for none, and then the storefront shows our own courses
 * only: GOLF_PARTNER `off` (the default); any brand but CheapestGo (ADR-0007); `mock` without
 * DEEMPLES_SITE_URL (its Book links must not reach the real deemples.com), or on the live deployment
 * (DEPLOY_ENV=production); `deemples` without every
 * DEEMPLES_* setting, or with an address that is not https. A setting that cannot work is said once.
 */
export function golfPartner(): GolfPartnerProvider | null {
    if (config.GOLF_PARTNER === 'off') return null;
    const brand = currentBrandName();
    if (brand !== 'CheapestGo') {
        warnOnce(`[golf-partner] GOLF_PARTNER=${config.GOLF_PARTNER} on ${brand}: partner courses are CheapestGo's only (ADR-0007)`);
        return null;
    }
    const siteUrl = httpsUrl(config.DEEMPLES_SITE_URL);
    if (config.GOLF_PARTNER === 'mock') {
        if (!siteUrl) {
            warnOnce('[golf-partner] GOLF_PARTNER=mock without an https DEEMPLES_SITE_URL: no partner courses');
            return null;
        }
        // Staging is a production build too (NODE_ENV), so the live deployment is told apart by DEPLOY_ENV.
        if (process.env.DEPLOY_ENV === 'production') {
            warnOnce('[golf-partner] GOLF_PARTNER=mock on the live deployment: made-up courses are never shown there');
            return null;
        }
        if (config.NODE_ENV === 'production') warnOnce('[golf-partner] GOLF_PARTNER=mock in production: the partner courses are made up');
        return new MockGolfPartner(siteUrl);
    }
    const apiUrl = httpsUrl(config.DEEMPLES_API_URL);
    const origin = config.DEEMPLES_ORIGIN?.trim();
    const publicKey = config.DEEMPLES_PUBLIC_KEY?.trim();
    const secretKey = config.DEEMPLES_SECRET_KEY?.trim();
    if (!apiUrl || !siteUrl || !origin || !publicKey || !secretKey) {
        warnOnce('[golf-partner] GOLF_PARTNER=deemples needs an https DEEMPLES_API_URL and DEEMPLES_SITE_URL, DEEMPLES_ORIGIN, DEEMPLES_PUBLIC_KEY and DEEMPLES_SECRET_KEY: no partner courses');
        return null;
    }
    deemples ??= new DeemplesProvider({ apiUrl, siteUrl, origin, publicKey, secretKey });
    return deemples;
}

/** For tests. */
export function resetGolfPartner(): void {
    deemples = null;
    warned = false;
}
