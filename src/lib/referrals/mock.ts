import { aviasalesDeepLink, aviasalesSearchPath } from '@/lib/referrals/aviasales';
import type { ReferralFlightProvider, ReferralFlightResult, ReferralFlightSearch, ReferralLeg, ReferralSlice } from '@/lib/referrals/types';

/**
 * Made-up Aviasales fares for local development (REFERRAL_PROVIDER=mock): never calls Travelpayouts,
 * so the "Recommended Referrals" section can be worked on without its token.
 *
 * The fares are believable rather than real: a mix of nonstop and one-stop flights on airlines that
 * fly in the region, at prices that scale with the cabin and the currency. The same search always
 * gets the same fares. Times carry no real time zone (every airport is at +00:00). Their links open
 * Aviasales' own search for the route and dates, with the marker when one is set, so a click still
 * shows what it would open.
 */

/** Airlines that sell these fares, with the hubs they connect through. */
const CARRIERS: Array<{ code: string; hub: string }> = [
    { code: 'KE', hub: 'ICN' }, { code: 'OZ', hub: 'ICN' }, { code: '7C', hub: 'ICN' },
    { code: 'PR', hub: 'MNL' }, { code: '5J', hub: 'MNL' }, { code: 'CX', hub: 'HKG' },
    { code: 'SQ', hub: 'SIN' }, { code: 'JL', hub: 'NRT' }, { code: 'NH', hub: 'HND' },
    { code: 'TG', hub: 'BKK' }, { code: 'VJ', hub: 'SGN' }, { code: 'CI', hub: 'TPE' },
];

/** Roughly what one US dollar buys, so a mock price reads right in the page's currency. */
const PER_USD: Record<string, number> = {
    USD: 1, KRW: 1450, PHP: 58, JPY: 155, EUR: 0.92, GBP: 0.79, SGD: 1.34, HKD: 7.8, TWD: 32,
    THB: 35, VND: 25_000, MYR: 4.5, IDR: 16_000, AUD: 1.52, CAD: 1.37, CNY: 7.2, INR: 84,
};

const CABIN_FACTOR = { economy: 1, premium_economy: 1.7, business: 3.4, first: 6 } as const;

/** A small, stable number from a string: the same search, the same fares. */
function seed(text: string): number {
    let h = 2166136261;
    for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
    return h >>> 0;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** YYYY-MM-DD plus minutes after its midnight, as ISO 8601 at +00:00. */
function at(day: string, minutes: number): string {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCMinutes(minutes);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00+00:00`;
}

function slice(from: string, to: string, day: string, carrier: { code: string; hub: string }, departMinutes: number,
    flyMinutes: number, stop: boolean, flightNo: number): ReferralSlice {
    const legs: ReferralLeg[] = [];
    const viaHub = stop && carrier.hub !== from && carrier.hub !== to;
    if (viaHub) {
        const first = Math.round(flyMinutes * 0.45);
        const layover = 95;
        legs.push({ origin: from, destination: carrier.hub, departureAt: at(day, departMinutes), arrivalAt: at(day, departMinutes + first), airline: carrier.code, flightNumber: `${carrier.code}${flightNo}` });
        const second = departMinutes + first + layover;
        legs.push({ origin: carrier.hub, destination: to, departureAt: at(day, second), arrivalAt: at(day, second + (flyMinutes - first)), airline: carrier.code, flightNumber: `${carrier.code}${flightNo + 1}` });
    } else {
        legs.push({ origin: from, destination: to, departureAt: at(day, departMinutes), arrivalAt: at(day, departMinutes + flyMinutes), airline: carrier.code, flightNumber: `${carrier.code}${flightNo}` });
    }
    return { departureAt: legs[0].departureAt, arrivalAt: legs[legs.length - 1].arrivalAt, legs };
}

const minutesBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 60_000);

export function mockReferralResults(search: ReferralFlightSearch, now: Date = new Date()): ReferralFlightResult[] {
    const base = seed(`${search.origin}-${search.destination}`);
    const flyMinutes = 95 + (base % 420);                  // 1h35 to 8h35 nonstop
    const fromUsd = 70 + (base % 260);                     // the route's cheapest one-way, in USD
    const currency = PER_USD[search.currency] ? search.currency : 'USD';
    const rate = PER_USD[currency];
    const decimals = rate >= 100 ? 0 : 2;
    const round = (n: number) => Number(n.toFixed(decimals));
    const foundAt = new Date(now.getTime() - (2 + (base % 30)) * 60 * 60 * 1000).toISOString();

    const count = 6 + (base % 5);                          // 6 to 10 fares
    const out: ReferralFlightResult[] = [];
    for (let i = 0; i < count; i++) {
        const carrier = CARRIERS[(base + i * 7) % CARRIERS.length];
        const stop = i % 3 === 1;
        const departMinutes = (360 + ((base >> 3) + i * 137) % 960);   // 06:00 to 22:00
        const flightNo = 100 + ((base + i * 53) % 800);
        const slices = [slice(search.origin, search.destination, search.departureDate, carrier, departMinutes, flyMinutes + (stop ? 60 : 0), stop, flightNo)];
        if (search.returnDate) {
            slices.push(slice(search.destination, search.origin, search.returnDate, carrier, 480 + (i * 89) % 780, flyMinutes, stop, flightNo + 10));
        }
        const usd = fromUsd * (1 + i * 0.11) * (stop ? 0.86 : 1) * (search.returnDate ? 1.8 : 1) * CABIN_FACTOR[search.cabinClass];
        const totalDurationMinutes = slices.reduce((sum, s) => sum + minutesBetween(s.departureAt, s.arrivalAt), 0);
        out.push({
            partner: 'aviasales',
            id: `mock-${search.origin}${search.destination}-${search.departureDate}-${i}`,
            price: { amount: round(usd * rate), currency },
            mainAirline: carrier.code,
            slices,
            totalDurationMinutes,
            foundAt,
            ticketPath: aviasalesSearchPath(search),
            cabinClass: search.cabinClass,
        });
    }
    return out;
}

export class MockReferralProvider implements ReferralFlightProvider {
    readonly partner = 'aviasales' as const;
    readonly mode = 'mock' as const;

    constructor(private readonly marker: string | undefined) {}

    async searchFlights(search: ReferralFlightSearch, signal: AbortSignal): Promise<ReferralFlightResult[]> {
        // As slow as the real thing can be, so the section's loading state shows.
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 600);
            signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
        });
        return mockReferralResults(search);
    }

    buildDeepLink(result: ReferralFlightResult): string {
        return aviasalesDeepLink(result.ticketPath, this.marker);
    }
}
