import { config } from '@/config';
import { logger } from '@/lib/logger';
import { LoungePairProvider } from '@/lib/lounges/loungepair';
import { MockLoungeProvider } from '@/lib/lounges/mock';
import type { LoungeProvider } from '@/lib/lounges/types';

/** One for the life of the process: it holds LoungePair's token between searches. */
let loungePair: LoungePairProvider | null = null;
let warned = false;

function warnOnce(message: string): void {
    if (warned) return;
    warned = true;
    logger.warn(message);
}

/**
 * The provider LOUNGE_PROVIDER names, or null: `off` (the default), and `loungepair` without both
 * of its credentials, answer every airport with no lounges, and the app shows no section.
 */
export function loungeProvider(): LoungeProvider | null {
    if (config.LOUNGE_PROVIDER === 'mock') {
        if (config.NODE_ENV === 'production') {
            warnOnce('[lounges] LOUNGE_PROVIDER=mock in production: the airport lounges are made up');
        }
        return new MockLoungeProvider();
    }
    if (config.LOUNGE_PROVIDER === 'loungepair') {
        const { LOUNGEPAIR_CLIENT_ID: clientId, LOUNGEPAIR_CLIENT_SECRET: clientSecret } = config;
        if (!clientId || !clientSecret) {
            warnOnce('[lounges] LOUNGE_PROVIDER=loungepair without LOUNGEPAIR_CLIENT_ID and LOUNGEPAIR_CLIENT_SECRET: no lounges are shown');
            return null;
        }
        loungePair ??= new LoungePairProvider({ clientId, clientSecret });
        return loungePair;
    }
    return null;
}

/** For tests. */
export function resetLoungeProvider(): void {
    loungePair = null;
    warned = false;
}

export interface LoungeProviderState {
    /** LOUNGE_PROVIDER as set. */
    setting: 'off' | 'mock' | 'loungepair';
    /** Whether lounges are being asked for at all: loungepair needs both credentials, mock always is, off never. */
    configured: boolean;
    /** LoungePair refused us (401, 403 or 429) and is not asked until then; ISO, or null. */
    pausedUntil: string | null;
}

/** For the back office: what LOUNGE_PROVIDER says, and whether it can work. Never the credentials themselves. */
export function loungeProviderState(): LoungeProviderState {
    const provider = loungeProvider();
    const paused = provider instanceof LoungePairProvider ? provider.pausedUntilDate() : null;
    return { setting: config.LOUNGE_PROVIDER, configured: provider !== null, pausedUntil: paused?.toISOString() ?? null };
}
