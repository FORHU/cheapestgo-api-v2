import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Prisma, PrismaClient } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import { HotelsController } from '@/controllers/hotels.controller';
import { setHotelProviderForTests } from '@/lib/hotels/providers/factory';
import { TravelgateXProvider } from '@/lib/hotels/providers/travelgatex.provider';
import { tgxGraphQL } from '@/lib/hotels/travelgatex';

const rows = vi.hoisted(() =>
    [
        ['100', 'Larnaca', 'CY', 34.92, 33.63],
        ['101', 'Paphos', 'CY', 34.77, 32.42],
        ['102', 'Makati', 'PH', 14.56773, 121.02966],
        ['103', 'Makati', 'PH', 14.551, 121.023],
        ['104', 'Muntinlupa', 'PH', 14.41923, 121.04316],
        ['105', 'El Nido', 'PH', 11.2, 119.42],
    ].map(([hotel_id, city, country, lat, lng]) => ({
        hotel_id: String(hotel_id),
        city: String(city),
        country: String(country),
        lat: Number(lat),
        lng: Number(lng),
        name: 'Hotel ' + hotel_id,
        images: ['photo.jpg'],
        amenities: [],
    })),
);
const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/lib/prisma', () => ({
    prisma: {
        $queryRaw: query,
        hotel_markup_settings: { findUnique: async () => null },
        hotel_content: {
            findMany: async ({ where }: { where: { hotel_id: { in: string[] } } }) =>
                rows.filter((r) => where.hotel_id.in.includes(r.hotel_id)),
        },
        hotel_reviews: { findMany: async () => [] },
    },
}));
vi.mock('@/lib/hotels/travelgatex', async (orig) => ({
    ...(await orig<typeof import('@/lib/hotels/travelgatex')>()),
    tgxGraphQL: vi.fn(),
}));
vi.mock('@/lib/maintenance', () => ({ staysUnderMaintenance: async () => false }));
vi.mock('@/lib/redis', () => ({ redis: { getBuffer: async () => null, setex: async () => undefined } }));

it.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)(
    'sends the same scoped hotel IDs to Hotel-X and to both search responses',
    async () => {
        const db = new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL });
        setHotelProviderForTests(new TravelgateXProvider());
        const app = express();
        const controller = new HotelsController();
        app.use(express.json());
        app.post('/stream', controller.searchStream);
        app.post('/search', controller.search);
        const server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
        let asked: string[] = [];
        vi.mocked(tgxGraphQL).mockImplementation(async (_q, v) => {
            const ids: string[] = v?.criteria.hotels;
            asked.push(...ids);
            return {
                data: {
                    hotelX: {
                        search: {
                            options: [...ids, '999'].map((id) => ({
                                hotelCode: id,
                                id,
                                token: id,
                                status: 'OK',
                                paymentType: 'MERCHANT',
                                boardCode: 'RO',
                                rooms: [],
                                price: { currency: 'USD', gross: 240, net: 200 },
                            })),
                        },
                    },
                },
            };
        });
        try {
            await db.$transaction(
                async (tx) => {
                    await tx.$executeRaw`CREATE TEMP TABLE hotel_content(hotel_id text,name text,country text,
                city text,address text,lat float8,lng float8,review_count int, delisted_at timestamptz) ON COMMIT DROP`;
                    await tx.$executeRaw(Prisma.sql`INSERT INTO hotel_content(hotel_id,name,country,city,lat,lng) VALUES
                ${Prisma.join(rows.map((r) => Prisma.sql`(${r.hotel_id},${r.name},${r.country},${r.city},${r.lat},${r.lng})`))}`);
                    query.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) =>
                        strings[0]?.trim() === 'SELECT hotel_id' || strings[0]?.includes('AS rank')
                            ? tx.$queryRaw(strings, ...values)
                            : rows,
                    );
                    const cases: [Record<string, string>, string[]][] = [
                        [{ destination: 'Cyprus', rung: 'country', countryCode: 'CY' }, ['100', '101']],
                        [{ destination: 'Larnaca District', rung: 'district', countryCode: 'CY' }, ['100']],
                        [
                            { destination: 'NCR', rung: 'province', countryCode: 'PH', placeId: 'ph:1300000000' },
                            ['102', '103', '104'],
                        ],
                        [{ destination: 'Makati', rung: 'city', countryCode: 'PH' }, ['102', '103']],
                        [
                            {
                                destination: 'Poblacion',
                                cityName: 'Makati',
                                canonicalCity: 'Makati',
                                districtName: 'Poblacion',
                                rung: 'district',
                                countryCode: 'PH',
                                placeId: 'ph:1380300020',
                            },
                            ['102'],
                        ],
                    ];
                    // Give each route a distinct stay so both exercise a cold Hotel-X lookup.
                    let day = 10;
                    for (const [place, ids] of cases) {
                        for (const route of ['/stream', '/search']) {
                            asked = [];
                            const response = await fetch(url + route, {
                                method: 'POST',
                                headers: { 'content-type': 'application/json' },
                                body: JSON.stringify({
                                    ...place,
                                    adults: 2,
                                    checkIn: `2027-01-${day++}`,
                                    checkOut: '2027-01-25',
                                }),
                            });
                            expect(response.status).toBe(200);
                            const text = await response.text();
                            expect(asked, place.destination + route).toEqual(ids);
                            if (route === '/stream') {
                                const frames = text
                                    .trim()
                                    .split('\n\n')
                                    .map((s) => JSON.parse(s.slice(6)));
                                for (const source of ['catalog', 'availability']) {
                                    expect(
                                        frames.find((f) => f.source === source).data.map((h: { id: string }) => h.id),
                                    ).toEqual(ids);
                                }
                                expect(frames.at(-1)).toMatchObject({ type: 'done', tgxCount: ids.length });
                            } else {
                                expect(
                                    JSON.parse(text)
                                        .data.map((h: { id: string }) => h.id)
                                        .sort(),
                                ).toEqual(ids);
                            }
                        }
                    }
                },
                { timeout: 15000 },
            );
        } finally {
            setHotelProviderForTests(null);
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await db.$disconnect();
        }
    },
);
