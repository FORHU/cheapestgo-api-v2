import { beforeEach, describe, expect, it, vi } from 'vitest';
import { changeRecord, compactSlices } from '@/lib/flights/airlineChanges';
import { acceptScheduleChange, recordAirlineChange, resolveScheduleChange } from '@/services/scheduleChanges.service';

const db = vi.hoisted(() => ({
    rows: new Map<string, any>(),
    booking: { id: '11111111-1111-4111-8111-111111111111', booking_reference: 'CG-ABC', pnr: 'PNR1' } as any,
    notifications: [] as string[],
    audit: [] as any[],
    accepted: [] as string[],
}));

vi.mock('@/lib/prisma', () => ({
    prisma: {
        flight_bookings: { findFirst: vi.fn(async () => db.booking) },
        flight_schedule_changes: {
            findUnique: vi.fn(async ({ where }: any) => where.duffel_change_id
                ? [...db.rows.values()].find(r => r.duffel_change_id === where.duffel_change_id) ?? null
                : db.rows.get(where.id) ?? null),
            upsert: vi.fn(async ({ where, create, update }: any) => {
                const found = [...db.rows.values()].find(r => r.duffel_change_id === where.duffel_change_id);
                const row = found ? { ...found, ...update } : { id: 'row-' + (db.rows.size + 1), resolved_at: null, ...create };
                db.rows.set(row.id, row);
                return row;
            }),
            update: vi.fn(async ({ where, data }: any) => {
                const row = { ...db.rows.get(where.id), ...data };
                db.rows.set(where.id, row);
                return row;
            }),
        },
    },
}));
vi.mock('@/lib/admin/notify', () => ({ createNotification: vi.fn(async (title: string) => { db.notifications.push(title); }) }));
vi.mock('@/lib/admin/audit', () => ({ logAdminAction: vi.fn(async (e: any) => { db.audit.push(e); }) }));
vi.mock('@/repositories/adminBookings.repository', () => ({ findDuffelOrderId: vi.fn(async () => 'ord_1') }));
vi.mock('@/lib/flights/duffel', () => ({
    listDuffelAirlineChanges: vi.fn(async () => []),
    acceptDuffelAirlineChange: vi.fn(async (id: string) => {
        db.accepted.push(id);
        return { id, action_taken: 'accepted', action_taken_at: '2026-12-22T05:00:00Z', available_actions: [] };
    }),
}));


const duffelChange = (over: Record<string, unknown> = {}) => ({
    id: 'aic_1', order_id: 'ord_1', created_at: '2026-12-22T01:00:00Z',
    available_actions: ['accept', 'cancel', 'change'], action_taken: null, action_taken_at: null,
    removed: [{ origin: { iata_code: 'MNL' }, destination: { iata_code: 'NRT' }, segments: [{
        origin: { iata_code: 'MNL' }, destination: { iata_code: 'NRT' },
        departing_at: '2027-01-10T08:00:00', arriving_at: '2027-01-10T13:00:00',
        marketing_carrier: { iata_code: 'PR' }, marketing_carrier_flight_number: '428',
        passengers: [{ passenger_id: 'pas_1', baggages: [] }],
    }] }],
    added: [{ origin: { iata_code: 'MNL' }, destination: { iata_code: 'NRT' }, segments: [{
        origin: { iata_code: 'MNL' }, destination: { iata_code: 'NRT' },
        departing_at: '2027-01-10T11:30:00', arriving_at: '2027-01-10T16:30:00',
        marketing_carrier: { iata_code: 'PR' }, marketing_carrier_flight_number: '432',
    }] }],
    ...over,
});

beforeEach(() => {
    db.rows.clear(); db.notifications.length = 0; db.audit.length = 0; db.accepted.length = 0;
    process.env.BRAND_NAME = 'CheapestGo';
});

describe('compacting a Duffel change', () => {
    it('keeps places, times and flight numbers and drops passenger data', () => {
        const [slice] = compactSlices(duffelChange().removed);
        expect(slice.segments[0]).toEqual({
            origin: 'MNL', destination: 'NRT', departingAt: '2027-01-10T08:00:00',
            arrivingAt: '2027-01-10T13:00:00', flight: 'PR 428',
        });
        expect(JSON.stringify(slice)).not.toContain('pas_1');
    });

    it('ignores an action Duffel does not define', () => {
        expect(changeRecord(duffelChange({ action_taken: 'surprise' })).action_taken).toBeNull();
    });
});

describe('recording a change from the webhook', () => {
    it('opens a row linked to the booking and tells staff once', async () => {
        const row = await recordAirlineChange(duffelChange());
        expect(row).toMatchObject({ duffel_change_id: 'aic_1', flight_booking_id: db.booking.id, brand: 'CheapestGo', resolved_at: null });
        await recordAirlineChange(duffelChange());   // Duffel redelivers
        expect(db.rows.size).toBe(1);
        expect(db.notifications).toEqual(['Airline schedule change']);
    });

    it('closes a change someone already answered in the Duffel dashboard', async () => {
        const row = await recordAirlineChange(duffelChange({ action_taken: 'accepted', action_taken_at: '2026-12-22T02:00:00Z' }));
        expect(row?.resolved_by).toBe('Duffel');
        expect(db.notifications).toEqual([]);
    });
});

describe('acting on a change', () => {
    it('accepts at Duffel, closes the row and records who did it', async () => {
        const row = await recordAirlineChange(duffelChange());
        const done = await acceptScheduleChange(row!.id, { id: 'u1', email: 'ops@example.test', role: 'admin' }, 'Traveller agreed');
        expect(db.accepted).toEqual(['aic_1']);
        expect(done).toMatchObject({ action_taken: 'accepted', resolved_by: 'ops@example.test' });
        expect(db.audit.at(-1)).toMatchObject({ action: 'schedule_change_accepted', reason: 'Traveller agreed' });
    });

    it('refuses to accept a change that belongs to the other storefront', async () => {
        const row = await recordAirlineChange(duffelChange(), 'AirangGo');
        await expect(acceptScheduleChange(row!.id, { id: 'u1' })).rejects.toMatchObject({ code: 'WRONG_INSTANCE' });
        expect(db.accepted).toEqual([]);
    });

    it('refuses when Duffel offers no acceptance, and refuses a second answer', async () => {
        const row = await recordAirlineChange(duffelChange({ available_actions: ['update'] }));
        await expect(acceptScheduleChange(row!.id, { id: 'u1' })).rejects.toMatchObject({ code: 'NOT_ACCEPTABLE' });
        await resolveScheduleChange(row!.id, { id: 'u1', email: 'ops@example.test' }, 'Cancelled and refunded');
        await expect(resolveScheduleChange(row!.id, { id: 'u1' }, 'again')).rejects.toMatchObject({ code: 'ALREADY_RESOLVED' });
    });
});
