/**
 * The property record a booking keeps for itself (ADR-0007).
 *
 * CG-EK8YNF's voucher printed a hotel name and nothing else the day before the guest arrived,
 * while TravelgateX held the telephone and both schedules the whole time. The catalogue is
 * written by three jobs that fill different columns, and the one that fetches a phone number
 * covers the thirty most-searched cities — so a booked hotel outside them never gets one.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('@/config', () => ({ config: { TRAVELGATEX_API_KEY: 'k', TRAVELGATEX_CODE: '38327' } }));
const tgx = vi.hoisted(() => ({ tgxGraphQL: vi.fn(), getTgxConfig: vi.fn(() => ({ accessCode: '38327' })) }));
vi.mock('@/lib/hotels/travelgatex', () => tgx);

import { capturePropertySnapshot } from '@/lib/hotels/propertySnapshot';

/** The shape TravelgateX really answered with for 9866104 on 2026-12-11. */
const LIVE = {
    data: { hotelX: { hotels: { edges: [{ node: { hotelData: {
        code: '9866104', hotelName: 'The Grand Mansion Menteng',
        location: { coordinates: { latitude: -6.200764, longitude: 106.84766 },
            address: 'Jl. borobudur No.10 Pegangsaan,, Jakarta', city: 'Jakarta', country: 'ID', zipCode: null },
        contact: { email: 'sm@thegrandmansion.co.id', telephone: '+622180600099' },
        checkIn:  { schedule: { startTime: '14:00' }, instructions: [
            { language: 'de', text: 'Deutsch' }, { language: 'en', text: 'Arrive after 14:00.' }] },
        checkOut: { schedule: { startTime: '12:00' } },
    } } }] } } },
};

describe('capturing the property at the moment of sale', () => {
    beforeEach(() => vi.clearAllMocks());

    it('keeps what the supplier said, including the number the catalogue never had', async () => {
        tgx.tgxGraphQL.mockResolvedValue(LIVE);

        const snap = await capturePropertySnapshot('9866104');

        expect(snap).toMatchObject({
            source: 'travelgatex', hotelCode: '9866104',
            phone: '+622180600099', email: 'sm@thegrandmansion.co.id',
            checkInTime: '14:00', checkOutTime: '12:00',
            city: 'Jakarta', country: 'ID',
            latitude: -6.200764, longitude: 106.84766,
        });
        expect(snap?.capturedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('prefers the property\'s English arrival note', async () => {
        tgx.tgxGraphQL.mockResolvedValue(LIVE);
        expect((await capturePropertySnapshot('9866104'))?.instructions).toBe('Arrive after 14:00.');
    });

    it('returns null rather than throwing when the supplier will not answer', async () => {
        // It runs after the money has moved. A snapshot that cannot be taken costs a phone
        // number; a throw here would cost the confirmation.
        tgx.tgxGraphQL.mockRejectedValue(new Error('upstream down'));
        await expect(capturePropertySnapshot('9866104')).resolves.toBeNull();
    });

    it('asks nothing when there is no hotel code', async () => {
        expect(await capturePropertySnapshot(null)).toBeNull();
        expect(tgx.tgxGraphQL).not.toHaveBeenCalled();
    });

    it('returns null for a hotel the supplier does not know', async () => {
        tgx.tgxGraphQL.mockResolvedValue({ data: { hotelX: { hotels: { edges: [] } } } });
        expect(await capturePropertySnapshot('nope')).toBeNull();
    });
});
