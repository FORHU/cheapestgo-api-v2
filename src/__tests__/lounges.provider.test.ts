import { describe, it, expect, vi, beforeEach } from 'vitest';

const cfg = vi.hoisted(() => ({
    NODE_ENV: 'development' as string,
    LOUNGE_PROVIDER: 'off' as 'off' | 'loungepair' | 'mock',
    LOUNGEPAIR_CLIENT_ID: undefined as string | undefined,
    LOUNGEPAIR_CLIENT_SECRET: undefined as string | undefined,
}));
vi.mock('@/config', () => ({ config: cfg }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));

import { loungeProvider, loungeProviderState, resetLoungeProvider } from '@/lib/lounges/provider';
import { LoungePairProvider } from '@/lib/lounges/loungepair';
import { MockLoungeProvider } from '@/lib/lounges/mock';
import { safeLounges, sortOutLounges } from '@/lib/lounges/normalize';

beforeEach(() => {
    Object.assign(cfg, {
        NODE_ENV: 'development', LOUNGE_PROVIDER: 'off', LOUNGEPAIR_CLIENT_ID: undefined, LOUNGEPAIR_CLIENT_SECRET: undefined,
    });
    log.warn.mockReset();
    resetLoungeProvider();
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

describe("LoungePair's provider", () => {
    it('is the same one every time, so its token is kept between searches', () => {
        Object.assign(cfg, { LOUNGE_PROVIDER: 'loungepair', LOUNGEPAIR_CLIENT_ID: 'id', LOUNGEPAIR_CLIENT_SECRET: 'secret' });
        const provider = loungeProvider();
        expect(provider).toBeInstanceOf(LoungePairProvider);
        expect(provider).toMatchObject({ partner: 'loungepair', mode: 'live' });
        expect(loungeProvider()).toBe(provider);
        expect(log.warn).not.toHaveBeenCalled();
    });

    it.each([
        ['client ID', { LOUNGEPAIR_CLIENT_SECRET: 'secret' }],
        ['client secret', { LOUNGEPAIR_CLIENT_ID: 'id' }],
    ])('is none without the %s, and says so once', (_label, credentials) => {
        Object.assign(cfg, { LOUNGE_PROVIDER: 'loungepair', ...credentials });
        expect(loungeProvider()).toBeNull();
        expect(loungeProvider()).toBeNull();
        expect(log.warn).toHaveBeenCalledTimes(1);
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('LOUNGEPAIR_CLIENT_ID and LOUNGEPAIR_CLIENT_SECRET'));
    });
});

describe('the made-up lounges', () => {
    const mock = new MockLoungeProvider();
    const signal = new AbortController().signal;
    const at = async (airport: string) => (await mock.airportLounges(airport, signal)).lounges;

    it('has more than three at Manila, some at Seoul and Tokyo Narita, and none elsewhere', async () => {
        expect((await at('MNL')).length).toBeGreaterThan(3);
        expect((await at('ICN')).length).toBeGreaterThan(0);
        expect((await at('NRT')).length).toBeGreaterThan(0);
        expect(await mock.airportLounges('LAX', signal)).toEqual({ lounges: [], dropped: [] });
    });

    it('has one lounge with no price, as a real airport may', async () => {
        expect((await at('MNL')).some(l => l.price === null)).toBe(true);
    });

    it('makes lounges the cleaning keeps, all but the showers made to be dropped', async () => {
        const lounges = await at('MNL');
        expect(safeLounges(lounges)).toHaveLength(lounges.length - 1);
        expect(sortOutLounges(lounges).dropped).toEqual([
            { id: 'mock-MNL-8', name: 'Transit Showers', reason: 'bad_link', detail: 'showers.example' },
        ]);
    });

    it('fails at Hong Kong, so a failed fetch can be seen without LoungePair', async () => {
        await expect(mock.airportLounges('HKG', signal)).rejects.toThrow('Mock: HKG is made to fail');
    });

    it('has every row the pages show: a spa and a sleep pod at Manila, arrivals and both at Seoul', async () => {
        expect((await at('MNL')).map(l => l.kind)).toEqual(expect.arrayContaining(['lounge', 'spa', 'sleep']));
        expect((await at('ICN')).map(l => l.access)).toEqual(expect.arrayContaining(['departures', 'arrivals', 'both']));
    });

    it('gives the same lounges every time', async () => {
        expect(await mock.airportLounges('ICN', signal)).toEqual(await mock.airportLounges('ICN', signal));
    });
});

describe('loungeProviderState', () => {
    it('says off, and not configured, by default', () => {
        expect(loungeProviderState()).toEqual({ setting: 'off', configured: false, pausedUntil: null });
    });

    it('says mock', () => {
        cfg.LOUNGE_PROVIDER = 'mock';
        expect(loungeProviderState()).toEqual({ setting: 'mock', configured: true, pausedUntil: null });
    });

    it('says whether LoungePair has its credentials, never what they are', () => {
        Object.assign(cfg, { LOUNGE_PROVIDER: 'loungepair', LOUNGEPAIR_CLIENT_ID: 'id-1' });
        expect(loungeProviderState()).toEqual({ setting: 'loungepair', configured: false, pausedUntil: null });
        resetLoungeProvider();
        cfg.LOUNGEPAIR_CLIENT_SECRET = 'secret-1';
        const state = loungeProviderState();
        expect(state).toEqual({ setting: 'loungepair', configured: true, pausedUntil: null });
        expect(JSON.stringify(state)).not.toMatch(/id-1|secret-1/);
    });

    it('says until when LoungePair is not asked', () => {
        Object.assign(cfg, { LOUNGE_PROVIDER: 'loungepair', LOUNGEPAIR_CLIENT_ID: 'id', LOUNGEPAIR_CLIENT_SECRET: 'secret' });
        const until = new Date('2026-12-22T06:05:00.000Z');
        vi.spyOn(loungeProvider() as LoungePairProvider, 'pausedUntilDate').mockReturnValue(until);
        expect(loungeProviderState().pausedUntil).toBe('2026-12-22T06:05:00.000Z');
    });
});
