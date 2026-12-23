import { localAreaSuggestions } from '@/lib/geo/hotelAreas';
import { describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { destinationInventory } from '@/lib/hotels/destinationInventory';

// A temporary table shadows the real catalog inside this transaction.
const url = process.env.STAFF_AUTH_TEST_DATABASE_URL;
describe.skipIf(!url)('destination inventory in PostgreSQL', () => {
    it('separates countries, regions, cities and barangays, including ambiguous names and cross-border neighbors', async () => {
        const client = new PrismaClient({ datasourceUrl: url });
        try {
            await client.$transaction(async tx => {
                await tx.$executeRaw`CREATE TEMP TABLE hotel_content (hotel_id text, name text DEFAULT 'Hotel',
                    city text, address text, country text, lat float8, lng float8, review_count int DEFAULT 1,
                    delisted_at timestamptz) ON COMMIT DROP`;
                await tx.$executeRaw`INSERT INTO hotel_content (hotel_id,city,country,lat,lng) VALUES
                    ('100','Gangnam-gu','KR',37.4979,127.0276), ('101','Jung-gu','KR',37.5636,126.9821),
                    ('102','Seoul','KR',37.4563,126.7052), ('103','Bucheon','KR',37.5035,126.7660),
                    ('104','Seúl','KR',0,0), ('105','Seoul','US',0,0),
                    ('106','London','GB',51.5074,-0.1278), ('107','London','CA',42.9849,-81.2453)`;
                const seoul = { cityName: 'Seoul', checkin: '2026-12-30', checkout: '2027-01-01' };
                const strict = { ...seoul, inventoryScope: 'city' as const };
                expect(await destinationInventory(strict, tx)).toEqual(['100', '101', '104']);
                expect(await destinationInventory({ ...seoul, inventoryScope: 'nearby', lat: 37.566679, lng: 126.978291 }, tx))
                    .toEqual(['100', '101', '102', '103']);
                const london = { ...strict, cityName: 'London' };
                expect(await destinationInventory(london, tx)).toEqual([]);
                expect(await destinationInventory({ ...london, lat: 51.5, lng: -0.12 }, tx)).toEqual(['106']);
                expect(await destinationInventory({ ...london, countryCode: 'GB' }, tx)).toEqual(['106']);
                await tx.$executeRaw`INSERT INTO hotel_content(hotel_id,city,country,lat,lng,address) VALUES
                    ('200','Larnaca','CY',34.92,33.63,'Harbor, Larnaca'),
                    ('201','Paphos','CY',34.77,32.42,'West, Paphos'), ('202','Athens','GR',37.98,23.73,'Athens'),
                    ('203','Makati','PH',14.56773,121.02966,'City of Makati'),
                    ('204','Makati','PH',14.551,121.023,'City of Makati'),
                    ('205','Muntinlupa','PH',14.41923,121.04316,'Alabang'),
                    ('206','El Nido','PH',11.20,119.42,'El Nido'),
                    ('207','Tokyo','JP',35.661,139.704,'11-2, Shibuya-ku, Tokyo'),
                    ('208','Tokyo','JP',35.660,139.707,'Shibuya Road, Tokyo'),
                    ('209','Quezon City','PH',0,0,'Poblacion'),
                    ('210','New York','US',40.72,-74.00,'Lower Manhattan'),
                    ('211','Los Angeles','US',34.05,-118.24,'Los Angeles'),
                    ('212','Oakland','US',37.80,-122.27,'Oakland'),
                    ('213','Haeundae-gu','KR',35.159,129.160,'Haeundae'), ('214','Gimhae','KR',35.228,128.889,'Gimhae')`;
                const select = (p: Partial<Parameters<typeof destinationInventory>[0]>) =>
                    destinationInventory({ ...seoul, ...p },tx);
                expect(await select({cityName:'Cyprus', inventoryScope:'country'})).toEqual(['200','201']);
                expect(await select({cityName:'Larnaca District',countryCode:'CY',inventoryScope:'district'})).toEqual(['200']);
                expect(await select({cityName:'California',countryCode:'US',inventoryScope:'province'})).toEqual(['211','212']);
                expect(await select({cityName:'Palawan',countryCode:'PH',inventoryScope:'province'})).toEqual(['206']);
                expect(await select({cityName:'Busan',countryCode:'KR',inventoryScope:'city'})).toEqual(['213']);
                const makati = {cityName:'Makati',countryCode:'PH',inventoryScope:'city' as const};
                expect(await select(makati)).toEqual(['203','204']);
                const barangay = { ...makati,inventoryScope:'district' as const,areaName:'Poblacion',parentCity:'Makati',
                    placeId:'ph:1380300020' };
                expect(await select(barangay)).toEqual(['203']);
                expect(await select({...barangay, placeId:undefined})).toEqual(['203']);
                expect(await select({...barangay, placeId:undefined, parentCity:undefined})).toEqual([]);
                expect(await select({...barangay, countryCode:'JP'})).toEqual([]);
                expect(await select({ cityName:'Tokyo',areaName:'Shibuya',parentCity:'Tokyo',countryCode:'JP',
                    inventoryScope:'district',bbox:[139.69,35.65,139.72,35.68] })).toEqual(['207']);
            });
        } finally {
            await client.$disconnect();
        }
    });
});

it('offers distinct barangays by parent and carries their stable identities', () => {
    const matches = localAreaSuggestions('Poblacion, Makati');
    expect(matches.some(m => m.id === 'ph:1380300020' && m.rung === 'district')).toBe(true);
    expect(localAreaSuggestions('Poblacion').filter(m => m.title === 'Poblacion').length).toBeGreaterThan(1);
});
