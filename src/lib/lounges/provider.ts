import { config } from '@/config';
import { logger } from '@/lib/logger';
import { MockLoungeProvider } from '@/lib/lounges/mock';
import type { LoungeProvider } from '@/lib/lounges/types';

let warned = false;

/**
 * The provider LOUNGE_PROVIDER names, or null: `off` (the default) answers every airport with no
 * lounges, and the app shows no section. `loungepair`, the real one, joins `mock` once LoungePair
 * has documented its Airport Discovery API.
 */
export function loungeProvider(): LoungeProvider | null {
    if (config.LOUNGE_PROVIDER !== 'mock') return null;
    if (config.NODE_ENV === 'production' && !warned) {
        warned = true;
        logger.warn('[lounges] LOUNGE_PROVIDER=mock in production: the airport lounges are made up');
    }
    return new MockLoungeProvider();
}

/** For tests. */
export function resetLoungeProviderWarnings(): void {
    warned = false;
}
