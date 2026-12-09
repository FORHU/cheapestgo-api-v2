import { config } from '@/config';

/**
 * Which optional parts of the recommender have their keys. Each part works without the others:
 * without Grok the picks come from the fixed fallback ranking; without Travelpayouts its catalogue
 * entries and Aviasales fares are left out instead of being tried and dropped.
 */
export const grokConfigured = (): boolean => Boolean(config.XAI_API_KEY && config.XAI_MODEL);

export const travelpayoutsConfigured = (): boolean => Boolean(
    config.TRAVELPAYOUTS_API_TOKEN && config.TRAVELPAYOUTS_MARKER && config.TRAVELPAYOUTS_TRS,
);

/** 'Trip.com' → 'tripcom': a program's name however TRAVELPAYOUTS_PROGRAMS writes it. */
const programKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Travelpayouts is configured and the account has joined this brand's program, by
 * TRAVELPAYOUTS_PROGRAMS. A program not joined refuses to convert its links, and the service drops
 * such a pick with nothing in its place, so it is better never offered. Booking.com and
 * GetYourGuide, for one, want 5,000 monthly users for three months first. With the list unset,
 * every program counts as joined.
 */
export function travelpayoutsJoined(brand: string): boolean {
    if (!travelpayoutsConfigured()) return false;
    const joined = (config.TRAVELPAYOUTS_PROGRAMS ?? '').split(',').map(programKey).filter(Boolean);
    return joined.length === 0 || joined.includes(programKey(brand));
}
