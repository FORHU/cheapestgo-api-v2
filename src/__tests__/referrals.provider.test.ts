import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    NODE_ENV: 'development' as string,
    REFERRAL_PROVIDER: 'aviasales' as 'aviasales' | 'mock',
    AVIASALES_MODE: 'data' as 'data' | 'search',
    TRAVELPAYOUTS_API_TOKEN: 'tp-token' as string | undefined,
    TRAVELPAYOUTS_MARKER: '123456' as string | undefined,
}));
vi.mock('@/config', () => ({ config: cfg }));
vi.mock('@/lib/redis', () => ({ redis: {} }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));

import { referralProvider, resetReferralProviderWarnings } from '@/lib/referrals/provider';
import { AviasalesProvider } from '@/lib/referrals/aviasales';
import { MockReferralProvider } from '@/lib/referrals/mock';

beforeEach(() => {
    Object.assign(cfg, { NODE_ENV: 'development', REFERRAL_PROVIDER: 'aviasales', AVIASALES_MODE: 'data', TRAVELPAYOUTS_API_TOKEN: 'tp-token', TRAVELPAYOUTS_MARKER: '123456' });
    log.warn.mockReset();
    resetReferralProviderWarnings();
});

describe('referralProvider', () => {
    it('is Aviasales in the configured mode', () => {
        const p = referralProvider();
        expect(p).toBeInstanceOf(AviasalesProvider);
        expect(p?.mode).toBe('data');
        cfg.AVIASALES_MODE = 'search';
        expect(referralProvider()?.mode).toBe('search');
    });

    it('is none without both Travelpayouts values, with one warning', () => {
        cfg.TRAVELPAYOUTS_MARKER = undefined;
        expect(referralProvider()).toBeNull();
        cfg.TRAVELPAYOUTS_MARKER = '123456';
        cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
        expect(referralProvider()).toBeNull();
        expect(log.warn).toHaveBeenCalledTimes(1);
    });

    it('is the mock with REFERRAL_PROVIDER=mock, Travelpayouts values or not', () => {
        cfg.REFERRAL_PROVIDER = 'mock';
        cfg.TRAVELPAYOUTS_API_TOKEN = undefined;
        const p = referralProvider();
        expect(p).toBeInstanceOf(MockReferralProvider);
        expect(p?.mode).toBe('mock');
        expect(log.warn).not.toHaveBeenCalled();
    });

    it('warns when the mock is on in production', () => {
        cfg.REFERRAL_PROVIDER = 'mock';
        cfg.NODE_ENV = 'production';
        expect(referralProvider()).toBeInstanceOf(MockReferralProvider);
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('made up'), {});
    });
});
