import express from 'express';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { HotelsController } from '@/controllers/hotels.controller';
import { setHotelProviderForTests } from '@/lib/hotels/providers/factory';
import { TravelgateXProvider } from '@/lib/hotels/providers/travelgatex.provider';
import { tgxGraphQL } from '@/lib/hotels/travelgatex';

const { rows, cache, catalogGate } = vi.hoisted(() => ({
    catalogGate: { wait: Promise.resolve() },
    rows: Array.from({ length: 1002 }, (_, i) => ({
        hotel_id: String(1000 + i), name: 'Hotel ' + i, city: i === 1001 ? 'Incheon' : 'Seoul', country: 'KR',
        lat: 37.55, lng: 126.98, images: ['photo.jpg'], amenities: ['wifi'],
    })),
    cache: new Map<string, Buffer>(),
}));
vi.mock('@/lib/hotels/markupPolicy', () => ({ hotelMarkupEnabled: vi.fn(async () => true) }));
vi.mock('@/lib/hotels/travelgatex', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/hotels/travelgatex')>(), tgxGraphQL: vi.fn(),
}));
vi.mock('@/lib/hotels/destinationInventory', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/hotels/destinationInventory')>(),
    destinationInventory: (p: { inventoryScope: string }) => rows.filter(r => p.inventoryScope === 'nearby' || r.city === 'Seoul').map(r => r.hotel_id),
}));
vi.mock('@/lib/prisma', () => ({ prisma: {
    hotel_content: { findMany: async ({ where }: { where: { hotel_id: { in: string[] }; delisted_at?: null } }) => {
        if (where.delisted_at === null) await catalogGate.wait;
        return rows.filter(r => where.hotel_id.in.includes(r.hotel_id));
    } },
    hotel_reviews: { findMany: async () => [] }, $queryRaw: async () => rows,
} }));
vi.mock('@/lib/maintenance', () => ({ staysUnderMaintenance: async () => false }));
vi.mock('@/lib/redis', () => ({ redis: {
    getBuffer: async (key: string) => cache.get(key) ?? null,
    setex: async (key: string, _ttl: number, value: Buffer) => cache.set(key, value),
} }));

function rate(hotelCode: string) {
    return { hotelCode, id: hotelCode, status: 'OK', paymentType: 'MERCHANT', boardCode: 'RO',
        rooms: [], price: { currency: 'USD', gross: 240, net: 200 } };
}
const request = { destination: 'Seoul', cityScope: 'city', checkIn: '2026-12-30', checkOut: '2027-01-01',
    adults: 2, rooms: 2, lat: 37.56, lng: 126.98, countryCode: 'KR' };

describe('confirmed rates across the HTTP stream', () => {
    it('publishes a priced card before the slower batch, caches complete answers by scope and retries incomplete searches', async () => {
        setHotelProviderForTests(new TravelgateXProvider());
        const app = express();
        app.use(express.json());
        app.post('/search', new HotelsController().searchStream);
        const server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/search';
        let release!: () => void;
        const slow = new Promise<void>(resolve => { release = resolve; });
        let fail = false;
        const asked: string[][] = [];
        let active = 0;
        let peak = 0;
        let fifthBatchStarted!: () => void;
        const fifth = new Promise<void>(resolve => { fifthBatchStarted = resolve; });
        vi.mocked(tgxGraphQL).mockImplementation(async (_query, variables) => {
            if (!variables) throw new Error('Missing search criteria');
            const { hotels, occupancies } = variables.criteria;
            expect(occupancies).toEqual([{ paxes: [{ age: 30 }] }, { paxes: [{ age: 30 }] }]);
            asked.push(hotels);
            peak = Math.max(peak, ++active);
            if (asked.length === 5) fifthBatchStarted();
            if (hotels.includes('1200')) await slow;
            active--;
            if (hotels.includes('1200')) {
                if (fail) throw new Error('supplier timeout');
            }
            return { data: { hotelX: { search: { options: [rate(hotels[0]), rate('99999')] } } } };
        });
        const post = (over = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...request, ...over }), signal: AbortSignal.timeout(8000) });
        try {
            let showCatalog!: () => void;
            catalogGate.wait = new Promise(resolve => { showCatalog = resolve; });
            const first = await post();
            try {
                await vi.waitFor(() => expect(asked.length).toBeGreaterThan(0), { timeout: 500 });
            } finally { showCatalog(); }
            const reader = first.body!.pipeThrough(new TextDecoderStream()).getReader();
            let received = '';
            while (!received.includes('"source":"availability"')) {
                const frame = await reader.read();
                expect(frame.done).toBe(false);
                received += frame.value;
            }
            expect(received).toContain('"price":120');
            expect(received).not.toContain('"type":"done"');
            expect(asked.flat()).not.toContain('2001');
            await fifth; // A fifth chunk starts while the second is still held.
            expect(peak).toBeLessThanOrEqual(4);
            const joined = await post();
            release();
            for (;;) {
                const frame = await reader.read();
                if (frame.done) break;
                received += frame.value;
            }
            expect(received).toContain('"tgxCount":6');
            expect(received).not.toContain('99999');
            expect(await joined.text()).toContain('"tgxCount":6');
            expect(await (await post()).text()).toContain('"tgxCount":6');
            expect(asked).toHaveLength(6);
            // A narrower search can reuse every previously checked city hotel. The adjacent
            // property was outside that city and must get its own live rate.
            const nearby = await (await post({cityScope: 'nearby'})).text();
            expect(asked.slice(6)).toEqual([['2001']]);
            expect(nearby).toContain('"tgxCount":7');
            // A different stay has no reusable availability. An unanswered batch is retried.
            const otherStay = { cityScope: 'nearby', checkIn: '2027-02-10', checkOut: '2027-02-12' };
            fail = true;
            expect(await (await post(otherStay)).text()).toContain('"incomplete":true');
            expect(asked.flat()).toContain('2001');
            fail = false;
            expect(await (await post(otherStay)).text()).toContain('"incomplete":false');
            expect(asked.slice(13)).toEqual([expect.arrayContaining(['1200'])]);
        } finally {
            release();
            setHotelProviderForTests(null);
            server.closeAllConnections();
            await new Promise<void>(r => server.close(() => r()));
        }
    });
});
