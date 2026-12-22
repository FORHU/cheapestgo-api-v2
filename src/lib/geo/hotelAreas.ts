import path from 'node:path';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import type { AutocompleteResult } from '@/services/destinations.service';

type Rung = 'province' | 'city' | 'district';
type Area = {
    id: string;
    country: string;
    rung: Rung;
    kind: string;
    title: string;
    parent: string;
    west: number;
    south: number;
    east: number;
    north: number;
    lng: number;
    lat: number;
};
type Rings = [number, number][][][];
type Db = { prepare(sql: string): { all(...args: (string | number)[]): unknown[]; get(id: string): unknown } };
let database: Db;

/**
 * Loaded through `createRequire` rather than `require`, which is not a style choice.
 *
 * tsup/esbuild rewrites the specifier of every `require()` it recognises, stripping the
 * `node:` prefix. For every other builtin the bare name is an alias and nothing breaks, but
 * there is no bare `sqlite` — so the bundle shipped `require("sqlite")` and every hotel
 * destination lookup answered 500 with MODULE_NOT_FOUND. It is not a missing dependency and
 * not a Node version: `require('node:sqlite')` works inside the running container.
 *
 * `--external node:sqlite` does not help; esbuild strips the prefix either way. Going
 * through `createRequire` is what keeps the specifier out of its reach, and the build
 * asserts the prefix survived (see `build` in package.json).
 *
 * node:sqlite ships with the production Node 24 image.
 */
function db(): Db {
    const { DatabaseSync } = createRequire(__filename)('node:sqlite');
    return (database ??= new DatabaseSync(path.resolve('data/hotel-areas.sqlite'), { readOnly: true }));
}
const fields = 'a.id,a.country,a.rung,a.kind,a.title,a.parent,a.west,a.south,a.east,a.north,a.lng,a.lat';
const normalize = (s: string) =>
    s
        .normalize('NFKD')
        .replace(/\p{Mark}/gu, '')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');
const bareName = (s: string) =>
    normalize(s)
        .replace(/^(?:barangay|brgy\.?|province of|city of|municipality of)\s+/, '')
        .replace(/\s+(?:province|district|prefecture)$/, '');

/** Keep the parent in the label: many different barangays are named Poblacion. */
export function localAreaSuggestions(query: string): AutocompleteResult[] {
    const [name, ...parents] = query.split(',').map(bareName);
    if (name.length < 3) return [];
    const result = db()
        .prepare(
            `SELECT DISTINCT ${fields}, n.name FROM names n JOIN area a ON a.id=n.id
        WHERE n.name >= ? AND n.name < ? AND instr(lower(a.parent || ', ' || a.country), ?) > 0
        ORDER BY n.name <> ?, length(n.name), a.title, a.parent, a.id LIMIT 6`,
        )
        .all(name, name + '\u{10ffff}', parents.join(', '), name) as Area[];
    return [...new Map(result.map((a) => [a.id, a])).values()].map((a) => ({
        id: a.id,
        type: 'city',
        rung: a.rung,
        title: a.title,
        subtitle: a.kind + ' · ' + a.parent + (a.parent === a.country ? '' : ', ' + a.country),
        countryCode: a.country,
        lat: a.lat,
        lng: a.lng,
        bbox: [a.west, a.south, a.east, a.north],
    }));
}

/** A stored ID is authoritative. Resolve older geocoder links by country, level, name and context. */
export function hotelArea(
    p: {
        placeId?: string;
        areaName?: string;
        cityName?: string;
        parentCity?: string;
        countryCode?: string;
        lat?: number;
        lng?: number;
    },
    rung: Rung,
): { area: Area; rings: Rings } | undefined {
    const country = p.countryCode?.toUpperCase();
    let area: Area | undefined;
    if (p.placeId?.startsWith('ph:') || p.placeId?.startsWith('ne:')) {
        area = db()
            .prepare('SELECT ' + fields + ' FROM area a WHERE a.id=?')
            .get(p.placeId) as Area | undefined;
        if (
            !area ||
            area.country !== country ||
            (area.rung !== rung && !(rung === 'province' && area.id.startsWith('ne:')))
        )
            return;
    } else {
        if (!country) return;
        const names = [normalize(p.areaName || p.cityName || ''), bareName(p.areaName || p.cityName || '')];
        const rows = db()
            .prepare(
                `SELECT DISTINCT ${fields} FROM names n JOIN area a ON a.id=n.id
            WHERE n.name IN (?,?) AND a.country=? AND (a.rung=? OR (?='district' AND lower(a.kind)='district') OR (?='province' AND a.id LIKE 'ne:%'))`,
            )
            .all(...names, country, rung, rung, rung) as Area[];
        const matches = rows.filter(
            (a) =>
                (!p.parentCity || normalize(a.parent).includes(bareName(p.parentCity))) &&
                (p.lng == null ||
                    p.lat == null ||
                    (p.lng >= a.west && p.lng <= a.east && p.lat >= a.south && p.lat <= a.north)),
        );
        if (matches.length !== 1) return;
        area = matches[0];
    }
    const row = db().prepare('SELECT geometry FROM area WHERE id=?').get(area.id) as { geometry: Uint8Array };
    return { area, rings: JSON.parse(gunzipSync(row.geometry).toString('utf8')) as Rings };
}
