import { loungePairAirportUrl } from '@/lib/lounges/normalize';
import type { Lounge, LoungeAccess, LoungeKind, LoungeProvider, ProviderLounges } from '@/lib/lounges/types';

/**
 * Made-up offers for local development (LOUNGE_PROVIDER=mock), so the "Airport lounges" section
 * can be worked on without LoungePair's credentials. Never calls anyone; the same airport always
 * gets the same offers.
 *
 * Manila has five lounges (more than one row of cards), one of them unpriced, a spa and a sleep pod;
 * Seoul Incheon two lounges, one for arrivals only and one for arrivals and departures alike; Tokyo
 * Narita one lounge; anywhere else nothing. No photos: the kind's icon stands in. Every link is the
 * airport's real LoungePair page, so a click lands somewhere, but one: Manila's "Transit Showers" links
 * outside LoungePair, so the cleaning drops it. Hong Kong fails. The admin page's log (fetchLog.ts)
 * then shows a drop and a failure without LoungePair.
 */
type Made = {
    name: string;
    kind?: LoungeKind;
    terminal: string | null;
    location: string | null;
    usd: number | null;
    access?: LoungeAccess;
    url?: string;
};

const MADE_UP: Record<string, Made[]> = {
    MNL: [
        { name: 'Garden Lounge', terminal: 'Terminal 3', location: 'Airside, level 4', usd: 30 },
        { name: 'Skyline Lounge', terminal: 'Terminal 1', location: null, usd: 35 },
        { name: 'Runway Lounge', terminal: 'Terminal 1', location: 'Near gate 7', usd: null },
        { name: 'Harbour Lounge', terminal: 'Terminal 3', location: 'Airside, near gate 112', usd: 42 },
        { name: 'Terrace Lounge', terminal: 'Terminal 2', location: null, usd: 28 },
        { name: 'Wellness Spa', kind: 'spa', terminal: 'Terminal 3', location: 'Airside, level 3', usd: 40 },
        { name: 'Nap Pods', kind: 'sleep', terminal: 'Terminal 3', location: 'Airside, near gate 104', usd: 22 },
        { name: 'Transit Showers', terminal: 'Terminal 3', location: 'Airside, near gate 101', usd: 15, url: 'https://showers.example/mnl' },
    ],
    ICN: [
        { name: 'Harbour Lounge', terminal: 'Terminal 1', location: 'Airside, near gate 11', usd: 39 },
        { name: 'Skyline Lounge', terminal: 'Terminal 2', location: null, usd: 45 },
        { name: 'Arrivals Lounge', terminal: 'Terminal 1', location: 'Arrivals hall (landside)', usd: 25, access: 'arrivals' },
        { name: 'Plaza Lounge', terminal: 'Terminal 2', location: 'Landside (before security)', usd: 33, access: 'both' },
    ],
    NRT: [
        { name: 'Garden Lounge', terminal: 'Terminal 1', location: 'Airside, near gate 21', usd: 28 },
    ],
};

/** Airports the mock fails at, as LoungePair might. */
const FAILS = new Set(['HKG']);

export class MockLoungeProvider implements LoungeProvider {
    readonly partner = 'loungepair' as const;
    readonly mode = 'mock' as const;

    /** Answers at once, so the deadline the service gives it never comes into play. */
    async airportLounges(airport: string, _signal?: AbortSignal): Promise<ProviderLounges> {
        if (FAILS.has(airport)) throw new Error(`Mock: ${airport} is made to fail, to show a failed fetch`);
        const lounges: Lounge[] = (MADE_UP[airport] ?? []).map((m, i) => ({
            id: `mock-${airport}-${i + 1}`,
            name: m.name,
            kind: m.kind ?? 'lounge',
            terminal: m.terminal,
            location: m.location,
            image: null,
            price: m.usd === null ? null : { amount: m.usd, currency: 'USD' },
            serves: null,
            access: m.access ?? 'departures',
            url: m.url ?? loungePairAirportUrl(airport),
        }));
        return { lounges, dropped: [] };
    }
}
