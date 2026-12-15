import { afterEach, expect, it, vi } from 'vitest';
import { recentAvailability, rememberAvailability } from '@/lib/hotels/scopedAvailability';
import type { TgxOption } from '@/lib/hotels/travelgatex';

afterEach(() => vi.useRealTimers());

it('reuses only checked hotels for the same stay, within the original freshness window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const option = { hotelCode: '1', token: 'original' } as TgxOption;
    rememberAvailability('stay', ['1', '2'], new Map([['1', option]]), Date.now(), 15_000);
    expect(recentAvailability('stay', ['1', '2', '3'])).toEqual({ missing: ['3'], options: [option], until: 25_000 });
    expect(recentAvailability('other-stay', ['1']).missing).toEqual(['1']);
    expect(recentAvailability('stay', ['2']).missing).toEqual(['2']);

    vi.setSystemTime(20_000);
    rememberAvailability('stay', ['1'], new Map([['1', { ...option, token: 'older' }]]), 9_000, 15_000);
    expect(recentAvailability('stay', ['1']).options).toEqual([option]);
    vi.setSystemTime(25_000);
    expect(recentAvailability('stay', ['1', '2']).missing).toEqual(['1', '2']);
});

it('skips empty supplier answers and caps reuse at two minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const option = { hotelCode: '8' } as TgxOption;
    rememberAvailability('bounded', ['7'], new Map(), Date.now(), 900_000);
    rememberAvailability('bounded', ['8'], new Map([['8', option]]), Date.now(), 900_000);
    expect(recentAvailability('bounded', ['7', '8'])).toEqual({ missing: ['7'], options: [option], until: 220_000 });
    vi.setSystemTime(220_001);
    expect(recentAvailability('bounded', ['8']).missing).toEqual(['8']);
});
