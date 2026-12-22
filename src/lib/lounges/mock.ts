import { loungePairAirportUrl } from '@/lib/lounges/normalize';
import type { Lounge, LoungeProvider } from '@/lib/lounges/types';

/**
 * Made-up lounges for local development (LOUNGE_PROVIDER=mock), so the "Airport lounges" section
 * can be worked on without LoungePair's credentials. Never calls anyone; the same airport always
 * gets the same lounges.
 *
 * Manila has five (more than one row of cards), one of them
 * unpriced; Seoul Incheon two; Tokyo Narita one; anywhere else none. No photos: the section's
 * sofa stands in. Every link is the airport's real LoungePair page, so a click lands somewhere.
 */
type Made = [name: string, terminal: string | null, location: string | null, usd: number | null];

const MADE_UP: Record<string, Made[]> = {
    MNL: [
        ['Garden Lounge', 'Terminal 3', 'Airside, level 4', 30],
        ['Skyline Lounge', 'Terminal 1', null, 35],
        ['Runway Lounge', 'Terminal 1', 'Near gate 7', null],
        ['Harbour Lounge', 'Terminal 3', 'Airside, near gate 112', 42],
        ['Terrace Lounge', 'Terminal 2', null, 28],
    ],
    ICN: [
        ['Harbour Lounge', 'Terminal 1', 'Airside, near gate 11', 39],
        ['Skyline Lounge', 'Terminal 2', null, 45],
    ],
    NRT: [
        ['Garden Lounge', 'Terminal 1', 'Airside, near gate 21', 28],
    ],
};

export class MockLoungeProvider implements LoungeProvider {
    readonly partner = 'loungepair' as const;
    readonly mode = 'mock' as const;

    /** Answers at once, so the deadline the service gives it never comes into play. */
    async airportLounges(airport: string, _signal?: AbortSignal): Promise<Lounge[]> {
        return (MADE_UP[airport] ?? []).map(([name, terminal, location, usd], i) => ({
            id: `mock-${airport}-${i + 1}`,
            name,
            kind: 'lounge',
            terminal,
            location,
            image: null,
            price: usd === null ? null : { amount: usd, currency: 'USD' },
            serves: null,
            access: 'departures',
            url: loungePairAirportUrl(airport),
        }));
    }
}
