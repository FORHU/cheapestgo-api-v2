import { COUNTRY_SEARCH_LIST, resolveIsoCode } from '@/lib/countries';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { hotelLocationNames } from '@/lib/geo/hotelLocation';
import { hotelArea } from '@/lib/geo/hotelAreas';
import { hotelCountry, needsCountryCorrection, storedCountryCodes, territoryExtent } from '@/lib/geo/territories';
import seoulBoundary from '@/lib/geo/seoul-boundary.json';
import type { HotelSearchParams, InventoryScope } from '@/types/hotels';

const seoulNames = ['seoul', 'seúl', 'seoel', '서울', '서울특별시'];
const polygon = (ring: number[][]) => '(' + ring.map(([x, y]) => '(' + x + ',' + y + ')').join(',') + ')';
const seoulPolygon = polygon(seoulBoundary.ring);
const hasPoint = Prisma.sql`(lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180 AND (lat <> 0 OR lng <> 0))`;
const cap = 2000;

export function inventoryScope(
    rung?: string,
    mode?: string,
    district?: string,
    destination?: string,
): InventoryScope | undefined {
    if (rung === 'poi') return;
    if (rung === 'country') return 'country';
    if (['region', 'province', 'state'].includes(rung ?? '')) return 'province';
    if (
        district ||
        ['district', 'county', 'neighborhood', 'neighbourhood', 'locality', 'barangay', 'borough'].includes(rung ?? '')
    )
        return 'district';
    if (mode === 'nearby') return 'nearby';
    if (
        mode === 'city' ||
        rung === 'city' ||
        rung === 'municipality' ||
        seoulNames.includes(destination?.toLowerCase() ?? '')
    )
        return 'city';
}
function bounds([west, south, east, north]: number[]) {
    const longitude =
        west <= east ? Prisma.sql`lng BETWEEN ${west} AND ${east}` : Prisma.sql`(lng >= ${west} OR lng <= ${east})`;
    return Prisma.sql`${hasPoint} AND lat BETWEEN ${south} AND ${north} AND ${longitude}`;
}

function inCountry(iso: string) {
    if (!iso) return Prisma.sql`TRUE`;
    const codes = storedCountryCodes(iso);
    const territory = territoryExtent(iso);
    const evidence = territory?.boxes?.map(([s, n, w, e]) => bounds([w, s, e, n])) ?? [];
    if (territory?.cities?.size) evidence.push(Prisma.sql`lower(city) IN (${Prisma.join([...territory.cities])})`);
    return Prisma.sql`lower(country) IN (${Prisma.join(codes)}) ${
        evidence.length
            ? Prisma.sql`AND (lower(country) = ${iso.toLowerCase()} OR (${Prisma.join(evidence, ' OR ')}))`
            : Prisma.empty
    }`;
}
function addressPart(names: string[]) {
    // An entire administrative component can establish membership. A street or hotel containing the word cannot.
    return Prisma.sql`EXISTS (SELECT 1 FROM regexp_split_to_table(lower(address), '[,;]') part
        WHERE regexp_replace(trim(part), '^(barangay|brgy[.]?) +|(-ku|-gu| ward| district)$', '', 'g') IN (${Prisma.join(names)}))`;
}

function membership(p: HotelSearchParams, iso: string): Prisma.Sql {
    const scope = p.inventoryScope;
    if (scope === 'country') return iso ? Prisma.sql`TRUE` : Prisma.sql`FALSE`;
    const name = (p.areaName || p.cityName || '').trim();
    if (!name || !scope) return Prisma.sql`FALSE`;
    const seoul = scope === 'city' && iso === 'KR' && seoulNames.includes(name.toLowerCase());
    const names = seoul ? seoulNames : hotelLocationNames(name, iso).cityNames.map((n) => n.toLowerCase());
    const city = Prisma.sql`lower(city) IN (${Prisma.join(names)})`;
    if (scope === 'nearby') {
        if (p.lng == null || p.lat == null) return Prisma.sql`FALSE`;
        const span = 50 / 110.5;
        return Prisma.sql`${hasPoint} AND lat BETWEEN ${p.lat - span} AND ${p.lat + span}
            AND sin(radians(lat - ${p.lat})/2)^2 + cos(radians(${p.lat}::float8))*cos(radians(lat))
            * sin(radians(lng - ${p.lng})/2)^2 <= sin(50.0/(2*6371))^2`;
    }
    if (seoul)
        return Prisma.sql`((${bounds([126.75, 37.42, 127.2, 37.71])} AND ${seoulPolygon}::polygon @> point(lng,lat))
        OR (NOT coalesce(${hasPoint},false) AND ${city}))`;
    const boundary = hotelArea({ ...p, countryCode: iso }, scope);
    if (boundary) {
        const { west, south, east, north } = boundary.area;
        const polygons = boundary.rings.map(([shell, ...holes]) => ({
            shell: polygon(shell),
            holes: holes.map(polygon),
        }));
        return Prisma.sql`${bounds([west, south, east, north])} AND EXISTS (
            SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(polygons)}::jsonb) AS g(shell polygon, holes polygon[])
            WHERE point(lng,lat) <@ g.shell AND NOT (point(lng,lat) <@ ANY(g.holes)))`;
    }
    // A stale ID, a mismatched level, or a wrong-country ID cannot fall back to a similarly named place.
    if (/^(?:ph|ne):/.test(p.placeId ?? '')) return Prisma.sql`FALSE`;
    if (scope === 'city') {
        if (p.bbox) return Prisma.sql`${city} AND (NOT coalesce(${hasPoint},false) OR (${bounds(p.bbox)}))`;
        if (p.lat != null && p.lng != null)
            return Prisma.sql`${city} AND (${membership({ ...p, inventoryScope: 'nearby' }, iso)})`;
        return city;
    }
    if (!iso || (!p.bbox && !p.parentCity)) return Prisma.sql`FALSE`;
    const parts = [name.toLowerCase().replace(/^(?:barangay|brgy\.?)\s+|(?:-ku|-gu| ward| district)$/gi, '')];
    const own = Prisma.sql`(lower(city) IN (${Prisma.join(parts)}) OR ${addressPart(parts)})`;
    const parent = p.parentCity?.trim().toLowerCase();
    // Without an extent a parent is essential for names such as Central or Poblacion.
    return Prisma.sql`${own} ${p.bbox ? Prisma.sql`AND (${bounds(p.bbox)})` : Prisma.empty}
        ${parent ? Prisma.sql`AND (lower(city)=${parent} OR ${addressPart([parent])})` : Prisma.empty}`;
}

/** One deterministic, server-side selection for map/list cards and the supplier's hotel-code batches. */
export async function destinationInventory(
    p: HotelSearchParams,
    db: Pick<typeof prisma, '$queryRaw'> = prisma,
): Promise<string[]> {
    const name = (p.areaName || p.cityName || '').trim();
    const pickedCountry =
        p.inventoryScope === 'country'
            ? COUNTRY_SEARCH_LIST.find(
                  (c) => c.code.toLowerCase() === name.toLowerCase() || c.name.toLowerCase() === name.toLowerCase(),
              )?.code
            : undefined;
    const iso = (
        resolveIsoCode(p.countryCode) ||
        pickedCountry ||
        (seoulNames.includes(name.toLowerCase()) ? 'KR' : '')
    ).toUpperCase();
    const location = membership(p, iso);
    let country = inCountry(iso);
    if (!iso && p.inventoryScope === 'city' && !p.bbox && p.lat == null && p.lng == null) {
        country = Prisma.sql`lower(country) = (SELECT min(lower(country)) FROM hotel_content WHERE delisted_at IS NULL
            AND (${location}) HAVING count(DISTINCT lower(country))=1)`;
    }
    const eligible = Prisma.sql`FROM hotel_content WHERE delisted_at IS NULL AND name <> ''
        AND hotel_id ~ '^([0-9]+|[A-Z]{2}[0-9]+)$' AND (${country}) AND (${location})`;
    const ranking = Prisma.sql`ORDER BY coalesce(review_count,-1) DESC, hotel_id LIMIT ${cap}`;
    if (!iso || !needsCountryCorrection(iso)) {
        const rows = await db.$queryRaw<{ hotel_id: string }[]>`SELECT hotel_id ${eligible} ${ranking}`;
        return rows.map((r) => r.hotel_id);
    }
    const ids: string[] = [];
    let after = Prisma.empty;
    while (ids.length < cap) {
        const rows = await db.$queryRaw<
            { hotel_id: string; country: string; city: string; lat: number; lng: number; rank: number }[]
        >`
            SELECT hotel_id,country,city,lat,lng,coalesce(review_count,-1) AS rank
            ${eligible} ${after} ${ranking}`;
        for (const r of rows) {
            if (!iso || hotelCountry(r.country, r.city, r.lat, r.lng).toUpperCase() === iso) ids.push(r.hotel_id);
            if (ids.length === cap) break;
        }
        if (rows.length < cap) break;
        const last = rows[rows.length - 1];
        after = Prisma.sql`AND (coalesce(review_count,-1) < ${last.rank} OR
            (coalesce(review_count,-1) = ${last.rank} AND hotel_id > ${last.hotel_id}))`;
    }
    return ids;
}
