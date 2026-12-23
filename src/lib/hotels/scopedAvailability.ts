import type { TgxOption } from './travelgatex';

// A traveller often moves from a region to a city or district during the same stay.
// Keep only the cheapest sellable option per hotel and a short record of the other
// codes in a populated, fully answered batch. The membership query still runs for every place.
const recent = new Map<string, { option?: TgxOption; until: number }>();
const MAX_HOTELS = 16_000;
const MAX_AGE_MS = 120_000;

export function recentAvailability(stay: string, codes: string[]) {
    const missing: string[] = [];
    const options: TgxOption[] = [];
    let until = Infinity;
    const now = Date.now();
    for (const code of codes) {
        const key = stay + ':' + code;
        const entry = recent.get(key);
        if (!entry || entry.until <= now) {
            if (entry) recent.delete(key);
            missing.push(code);
            continue;
        }
        until = Math.min(until, entry.until);
        if (entry.option) options.push(entry.option);
    }
    // Never turn an entirely empty search into a cached verdict.
    if (!missing.length && !options.length) return { missing: codes, options, until: Infinity };
    return { missing, options, until };
}

export function rememberAvailability(
    stay: string, codes: string[], cheapest: Map<string, TgxOption>, started: number, freshnessMs: number,
) {
    const until = started + Math.min(MAX_AGE_MS, freshnessMs);
    if (!cheapest.size || !(until > Date.now())) return;
    for (const code of codes) {
        const key = stay + ':' + code;
        const existing = recent.get(key);
        // A slow concurrent request must not replace a more recent observation.
        if (existing && existing.until >= until) continue;
        recent.delete(key);
        recent.set(key, { option: cheapest.get(code), until });
    }
    while (recent.size > MAX_HOTELS) recent.delete(recent.keys().next().value!);
}
