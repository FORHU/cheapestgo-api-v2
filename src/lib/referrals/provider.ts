import { config } from '@/config';
import { logger } from '@/lib/logger';
import { AviasalesProvider } from '@/lib/referrals/aviasales';
import { MockReferralProvider } from '@/lib/referrals/mock';
import type { ReferralFlightProvider } from '@/lib/referrals/types';

let warned = false;
const warnOnce = (message: string, detail: Record<string, unknown> = {}) => {
    if (warned) return;
    warned = true;
    logger.warn(message, detail);
};

/**
 * The provider REFERRAL_PROVIDER names, or null when it cannot run: Aviasales without both
 * Travelpayouts values. With none, the section is simply never shown.
 */
export function referralProvider(): ReferralFlightProvider | null {
    if (config.REFERRAL_PROVIDER === 'mock') {
        if (config.NODE_ENV === 'production') {
            warnOnce('[referrals] REFERRAL_PROVIDER=mock in production: the "Recommended Referrals" offers are made up');
        }
        return new MockReferralProvider(config.TRAVELPAYOUTS_MARKER);
    }
    if (!config.TRAVELPAYOUTS_API_TOKEN || !config.TRAVELPAYOUTS_MARKER) {
        warnOnce('[referrals] TRAVELPAYOUTS_API_TOKEN or TRAVELPAYOUTS_MARKER is unset: no referral flight offers');
        return null;
    }
    return new AviasalesProvider(config.TRAVELPAYOUTS_API_TOKEN, config.TRAVELPAYOUTS_MARKER, config.AVIASALES_MODE);
}

/** For tests. */
export function resetReferralProviderWarnings(): void {
    warned = false;
}
