import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { hotelLocationNames } from '@/lib/geo/hotelLocation';
import seoulBoundary from '@/lib/geo/seoul-boundary.json';
import type { HotelSearchParams } from '@/types/hotels';

// Pinned municipal boundary; source and redistribution license are in the data file.
const seoulPolygon = '(' + seoulBoundary.ring.map(([lon, lat]) => '(' + lon + ',' + lat + ')').join(',') + ')';
const seoulNames = ['seoul', 'seúl', 'seoel', '서울', '서울특별시'];

/** One deterministic catalog selection for both the pins and the live supplier requests. */
export async function cityInventory(p: HotelSearchParams, db: Pick<typeof prisma, '$queryRaw'> = prisma): Promise<string[]> {
    const name = (p.cityName ?? '').trim();
    const isSeoul = seoulNames.includes(name.toLowerCase()) && (!p.countryCode || p.countryCode.toUpperCase() === 'KR');
    const { cityNames, countryCodes } = hotelLocationNames(isSeoul ? 'Seoul' : name, isSeoul ? 'KR' : p.countryCode);
    const names = (isSeoul ? seoulNames : cityNames).map(n => n.toLowerCase());
    const city = Prisma.sql`lower(city) IN (${Prisma.join(names)})`;
    let country = countryCodes?.length
        ? Prisma.sql`AND lower(country) IN (${Prisma.join(countryCodes.map(c => c.toLowerCase()))})` : Prisma.empty;
    // A name-only link can match cities in different countries. Wait for a place selection when ambiguous.
    if (!countryCodes?.length && !p.bbox && p.lat == null && p.lng == null) {
        country = Prisma.sql`AND lower(country) = (SELECT min(lower(country)) FROM hotel_content
            WHERE delisted_at IS NULL AND ${city} HAVING count(DISTINCT lower(country)) = 1)`;
    }
    let location = city;
    if (p.cityScope === 'nearby' || (!isSeoul && !p.bbox && p.lat != null && p.lng != null)) {
        const lat = p.lat ?? (isSeoul ? 37.566679 : undefined);
        const lng = p.lng ?? (isSeoul ? 126.978291 : undefined);
        if (lat == null || lng == null) throw new Error('Nearby hotel search requires a center');
        const latSpan = 50 / 110.5;
        location = Prisma.sql`lat BETWEEN ${lat - latSpan} AND ${lat + latSpan}
            AND sin(radians(lat - ${lat}) / 2)^2 + cos(radians(${lat}::float8)) * cos(radians(lat))
                * sin(radians(lng - ${lng}) / 2)^2 <= sin(50.0 / (2 * 6371))^2`;
        if (p.cityScope !== 'nearby') location = Prisma.sql`${city} AND (${location})`;
    } else if (isSeoul) {
        location = Prisma.sql`((lat BETWEEN 37 AND 38 AND lng BETWEEN 126 AND 128
            AND ${seoulPolygon}::polygon @> point(lng, lat))
            OR ((lat IS NULL OR lng IS NULL OR (lat = 0 AND lng = 0)) AND ${city}))`;
    } else if (p.bbox) {
        const [west, south, east, north] = p.bbox;
        location = Prisma.sql`${city} AND (lat IS NULL OR lng IS NULL OR (lat = 0 AND lng = 0)
            OR (lat BETWEEN ${south} AND ${north} AND lng BETWEEN ${west} AND ${east}))`;
    }
    const rows = await db.$queryRaw<{ hotel_id: string }[]>`
        SELECT hotel_id FROM hotel_content WHERE delisted_at IS NULL AND name <> ''
          AND hotel_id ~ '^([0-9]+|[A-Z]{2}[0-9]+)$' AND (${location}) ${country}
        ORDER BY review_count DESC NULLS LAST, hotel_id LIMIT 2000`;
    return rows.map(r => r.hotel_id);
}
