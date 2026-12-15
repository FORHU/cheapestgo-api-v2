import { describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { cityInventory } from '@/lib/hotels/cityInventory';

// A temporary table shadows the real catalog inside this transaction.
const url = process.env.STAFF_AUTH_TEST_DATABASE_URL;
describe.skipIf(!url)('city inventory in PostgreSQL', () => {
    it('keeps Seoul districts, excludes neighboring cities and widens only on request', async () => {
        const client = new PrismaClient({ datasourceUrl: url });
        try {
            await client.$transaction(async tx => {
                await tx.$executeRaw`CREATE TEMP TABLE hotel_content (hotel_id text, name text DEFAULT 'Hotel',
                    city text, country text, lat float8, lng float8, review_count int DEFAULT 1,
                    delisted_at timestamptz) ON COMMIT DROP`;
                await tx.$executeRaw`INSERT INTO hotel_content (hotel_id,city,country,lat,lng) VALUES
                    ('100','Gangnam-gu','KR',37.4979,127.0276), ('101','Jung-gu','KR',37.5636,126.9821),
                    ('102','Seoul','KR',37.4563,126.7052), ('103','Bucheon','KR',37.5035,126.7660),
                    ('104','Seúl','KR',0,0), ('105','Seoul','US',0,0),
                    ('106','London','GB',51.5074,-0.1278), ('107','London','CA',42.9849,-81.2453)`;
                const seoul = { cityName: 'Seoul', checkin: '2026-12-30', checkout: '2027-01-01' };
                const strict = { ...seoul, cityScope: 'city' as const };
                expect(await cityInventory(strict, tx)).toEqual(['100', '101', '104']);
                expect(await cityInventory({ ...seoul, cityScope: 'nearby', lat: 37.566679, lng: 126.978291 }, tx))
                    .toEqual(['100', '101', '102', '103']);
                const london = { ...strict, cityName: 'London' };
                expect(await cityInventory(london, tx)).toEqual([]);
                expect(await cityInventory({ ...london, lat: 51.5, lng: -0.12 }, tx)).toEqual(['106']);
                expect(await cityInventory({ ...london, countryCode: 'GB' }, tx)).toEqual(['106']);
            });
        } finally {
            await client.$disconnect();
        }
    });
});
