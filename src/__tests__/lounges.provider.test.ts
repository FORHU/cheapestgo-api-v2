import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    NODE_ENV: 'development' as string,
    LOUNGE_PROVIDER: 'off' as 'off' | 'mock',
}));
vi.mock('@/config', () => ({ config: cfg }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));

import { loungeProvider, resetLoungeProviderWarnings } from '@/lib/lounges/provider';
import { MockLoungeProvider } from '@/lib/lounges/mock';
import { safeLounges } from '@/lib/lounges/normalize';

beforeEach(() => {
    Object.assign(cfg, { NODE_ENV: 'development', LOUNGE_PROVIDER: 'off' });
    log.warn.mockReset();
    resetLoungeProviderWarnings();
});

describe('loungeProvider', () => {
    it('is none when lounges are off, the default', () => {
        expect(loungeProvider()).toBeNull();
    });

    it('is the made-up one when asked for', () => {
        cfg.LOUNGE_PROVIDER = 'mock';
        const provider = loungeProvider();
        expect(provider).toBeInstanceOf(MockLoungeProvider);
        expect(provider).toMatchObject({ partner: 'loungepair', mode: 'mock' });
        expect(log.warn).not.toHaveBeenCalled();
    });

    it('warns once when the made-up one runs in production', () => {
        Object.assign(cfg, { NODE_ENV: 'production', LOUNGE_PROVIDER: 'mock' });
        loungeProvider();
        loungeProvider();
        expect(log.warn).toHaveBeenCalledTimes(1);
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('LOUNGE_PROVIDER=mock in production'));
    });
});

describe('the made-up lounges', () => {
    const mock = new MockLoungeProvider();
    const signal = new AbortController().signal;

    it('has more than three at Manila, some at Seoul and Tokyo Narita, and none elsewhere', async () => {
        expect((await mock.airportLounges('MNL', signal)).length).toBeGreaterThan(3);
        expect((await mock.airportLounges('ICN', signal)).length).toBeGreaterThan(0);
        expect((await mock.airportLounges('NRT', signal)).length).toBeGreaterThan(0);
        expect(await mock.airportLounges('LAX', signal)).toEqual([]);
    });

    it('has one lounge with no price, as a real airport may', async () => {
        expect((await mock.airportLounges('MNL', signal)).some(l => l.price === null)).toBe(true);
    });

    it('makes lounges the cleaning keeps, every one', async () => {
        const lounges = await mock.airportLounges('MNL', signal);
        expect(safeLounges(lounges)).toHaveLength(lounges.length);
    });

    it('gives the same lounges every time', async () => {
        expect(await mock.airportLounges('ICN', signal)).toEqual(await mock.airportLounges('ICN', signal));
    });
});
