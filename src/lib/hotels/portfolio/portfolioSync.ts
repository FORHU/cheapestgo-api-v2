/**
 * Bring `hotel_content` into line with the OTV portfolio, from the TravelGateX Hotels API.
 *
 * Replaces the weekly ritual of a person downloading a 187 MB CSV from the TGX dashboard and
 * running an importer against each database in turn. Measured 2026-09-21 against access 38327:
 * 500 hotels a page, 2.24 ms a hotel, so the whole 1.24M portfolio lands in about 46 minutes.
 *
 * Three things happen, in this order:
 *
 *   1. every hotel OTV lists is inserted if new, and refreshed if known
 *   2. coordinates degraded by Nominatim are repaired from the supplier
 *   3. hotels OTV no longer lists are marked, and any that reappeared are unmarked
 *
 * What it will not do is overwrite Enrichment. Images, descriptions, amenities, review scores,
 * room groups and policies are collected from other sources over time and no supplier refresh
 * may destroy them; the update list below is an allowlist of Supplier-Owned Fields, not
 * "everything in the response". See CONTEXT.md for both terms.
 *
 * The work lives here rather than in the script that used to hold it so the cron route and the
 * command line run the same code. They differ only in which database they are handed.
 */

import type postgres from 'postgres';
import { tgxGraphQL, getTgxConfig } from '@/lib/hotels/travelgatex';
import { parsePortfolioPage, type PortfolioHotel } from './portfolio';

type Sql = postgres.Sql;

/** The API caps a page here regardless of what is asked for. */
/**
 * Hotels asked for per page.
 *
 * Measured on production 2026-12-09: a page costs about 36 seconds whatever it contains, and
 * the portfolio is ~1.27M hotels — 2,550 pages at 500, which is over a day of wall time. If
 * OTV's cost is per request rather than per hotel, a larger page divides that directly, which
 * is what [PortfolioSyncOptions.pageSize] exists to find out before anything is scheduled.
 */
const PAGE_SIZE = 500;

/** What OTV will be asked for, bounded so a probe cannot ask for something absurd. */
const MAX_PAGE_SIZE = 5_000;

/** Only the Supplier-Owned Fields. Asking for media or descriptions costs 3-4x per hotel. */
const PORTFOLIO_QUERY = `
query TgxPortfolio($criteria: HotelXHotelListInput!, $token: String) {
  hotelX {
    hotels(criteria: $criteria, token: $token) {
      token
      edges {
        node {
          hotelData {
            code hotelName categoryCode
            location { coordinates { latitude longitude } address city country }
            giataData { id }
          }
        }
      }
    }
  }
}`;

export interface PortfolioSyncOptions {
    dryRun?:   boolean;
    maxPages?: number;
    /** Hotels per page. Defaults to [PAGE_SIZE]; clamped to 1..MAX_PAGE_SIZE. */
    pageSize?: number;
}

export interface PortfolioSyncResult {
    accessCode: string;
    dryRun:     boolean;
    pages:      number;
    seen:       number;
    before:     number;
    after:      number;
    added:      number;
    delisted:   number;
    /** False when the supplier never showed us the end of the portfolio. Nothing was delisted. */
    complete:   boolean;
    minutes:    number;
}

/**
 * One page of hotels, written to `hotel_content` and recorded as seen.
 *
 * Every supplier value passes through COALESCE, so a thin response leaves what we already hold
 * intact. A supplier's null is an absence of news, not news of an absence — and a portfolio
 * pull that returned an empty city for every hotel would otherwise hollow out the catalogue in
 * one run, silently and irreversibly.
 */
async function writePage(sql: Sql, hotels: PortfolioHotel[]): Promise<number> {
    const codes = hotels.map(h => h.code);

    await sql`
        INSERT INTO otv_portfolio_seen (hotel_id)
        SELECT unnest(${sql.array(codes)}::text[])
        ON CONFLICT DO NOTHING
    `;

    const rows = await sql<{ inserted: boolean }[]>`
        INSERT INTO hotel_content
            (hotel_id, name, country, city, address, lat, lng, star_rating,
             giata_id, images, amenities, content_source, fetched_at)
        SELECT
            u.hotel_id,
            NULLIF(u.name, ''), NULLIF(u.country, ''), NULLIF(u.city, ''), NULLIF(u.address, ''),
            COALESCE(u.lat::float8, 0), COALESCE(u.lng::float8, 0), u.stars::int,
            NULLIF(u.giata, ''), ARRAY[]::text[], '[]'::jsonb, 'tgx', now()
        FROM unnest(
            ${sql.array(codes)}::text[],
            ${sql.array(hotels.map(h => h.name    ?? ''))}::text[],
            ${sql.array(hotels.map(h => h.country ?? ''))}::text[],
            ${sql.array(hotels.map(h => h.city    ?? ''))}::text[],
            ${sql.array(hotels.map(h => h.address ?? ''))}::text[],
            ${sql.array(hotels.map(h => (h.lat === null ? null : String(h.lat))))}::float8[],
            ${sql.array(hotels.map(h => (h.lng === null ? null : String(h.lng))))}::float8[],
            ${sql.array(hotels.map(h => String(h.stars)))}::text[],
            ${sql.array(hotels.map(h => h.giata ?? ''))}::text[]
        ) AS u(hotel_id, name, country, city, address, lat, lng, stars, giata)
        ON CONFLICT (hotel_id) DO UPDATE SET
            name        = COALESCE(EXCLUDED.name,    hotel_content.name),
            country     = COALESCE(EXCLUDED.country, hotel_content.country),
            city        = COALESCE(EXCLUDED.city,    hotel_content.city),
            address     = COALESCE(EXCLUDED.address, hotel_content.address),
            giata_id    = COALESCE(EXCLUDED.giata_id, hotel_content.giata_id),
            -- A category of 0 is "unrated", which is a gap in OTV's data rather than a claim
            -- that a five-star hotel has lost its stars.
            star_rating = CASE WHEN EXCLUDED.star_rating > 0
                               THEN EXCLUDED.star_rating ELSE hotel_content.star_rating END,

            -- ADR-0024's unfinished repair. 239,764 rows carry Nominatim coordinates written
            -- over the supplier's, with no original kept, and measured twice as likely to sit
            -- on a shared centroid as the rows left alone. osm_geocoded_at is what identifies
            -- them, and the supplier's own coordinate is what fixes them. Rows the geocoder
            -- never touched keep theirs: ETG is authoritative for the hotels ETG supplies.
            lat = CASE
                    WHEN EXCLUDED.lat = 0 THEN hotel_content.lat
                    WHEN hotel_content.osm_geocoded_at IS NOT NULL OR hotel_content.lat = 0
                        THEN EXCLUDED.lat
                    ELSE hotel_content.lat
                  END,
            lng = CASE
                    WHEN EXCLUDED.lng = 0 THEN hotel_content.lng
                    WHEN hotel_content.osm_geocoded_at IS NOT NULL OR hotel_content.lng = 0
                        THEN EXCLUDED.lng
                    ELSE hotel_content.lng
                  END,
            -- Repaired rows are no longer geocoded rows, and must not be repaired again.
            osm_geocoded_at = CASE
                    WHEN hotel_content.osm_geocoded_at IS NOT NULL
                         AND EXCLUDED.lat <> 0 AND EXCLUDED.lng <> 0
                    THEN NULL ELSE hotel_content.osm_geocoded_at
                  END,

            -- Listed again, so no longer delisted. A seasonal absence needs no intervention.
            delisted_at = NULL

        -- Only rows this page actually changes.
        --
        -- Without this, every one of 1.27M hotels is rewritten on every run: DO UPDATE writes
        -- a new row version whether or not a column differs, and each one costs an index entry
        -- in every index on the table and a WAL record to go with it. A portfolio barely moves
        -- between nights — a handful of hotels appear, a handful leave — so nearly all of that
        -- work was being done to store what was already there. Measured on production
        -- 2026-12-09: 30 seconds a 500-row page, against about one second for the same page
        -- read and discarded.
        --
        -- delisted_at leads deliberately. A hotel that is back must be relisted even when
        -- nothing else about it has changed, and that is the one case where every other test
        -- here is false.
        --
        -- Each column is guarded the way the SET above treats it, not merely compared: a null
        -- from the supplier is absence of news and leaves what we hold, so it must not count as
        -- a difference. The same for a zero category and a zero coordinate.
        WHERE hotel_content.delisted_at IS NOT NULL
           OR (EXCLUDED.name     IS NOT NULL AND hotel_content.name     IS DISTINCT FROM EXCLUDED.name)
           OR (EXCLUDED.country  IS NOT NULL AND hotel_content.country  IS DISTINCT FROM EXCLUDED.country)
           OR (EXCLUDED.city     IS NOT NULL AND hotel_content.city     IS DISTINCT FROM EXCLUDED.city)
           OR (EXCLUDED.address  IS NOT NULL AND hotel_content.address  IS DISTINCT FROM EXCLUDED.address)
           OR (EXCLUDED.giata_id IS NOT NULL AND hotel_content.giata_id IS DISTINCT FROM EXCLUDED.giata_id)
           OR (EXCLUDED.star_rating > 0
               AND hotel_content.star_rating IS DISTINCT FROM EXCLUDED.star_rating)
           -- The ADR-0024 repair: a supplier coordinate replaces a geocoded one, or fills a gap.
           OR (EXCLUDED.lat <> 0 AND EXCLUDED.lng <> 0
               AND hotel_content.osm_geocoded_at IS NOT NULL)
           OR (EXCLUDED.lat <> 0 AND hotel_content.lat = 0)
           OR (EXCLUDED.lng <> 0 AND hotel_content.lng = 0)
        RETURNING (xmax = 0) AS inserted
    `;

    // `xmax = 0` is true only for a row this statement inserted; an updated row carries the
    // id of the transaction that touched it. Counting here is what makes `added` mean what it
    // says — see the note on it in syncOtvPortfolio.
    return rows.reduce((n, r) => n + (r.inserted ? 1 : 0), 0);
}

export async function syncOtvPortfolio(
    sql: Sql,
    options: PortfolioSyncOptions = {},
): Promise<PortfolioSyncResult> {
    const dryRun   = options.dryRun ?? false;
    const maxPages = options.maxPages ?? Infinity;
    const pageSize = Math.min(Math.max(Math.trunc(options.pageSize ?? PAGE_SIZE), 1), MAX_PAGE_SIZE);

    const cfg = getTgxConfig();
    const started = Date.now();
    const minutes = () => Number(((Date.now() - started) / 60000).toFixed(1));
    console.log(`[otv-sync] access ${cfg.accessCode} page_size=${pageSize}${dryRun ? ' (dry run — no writes)' : ''}`);

    // An estimate, deliberately, and the single biggest saving in this job.
    //
    // `count(*)` on `hotel_content` is a sequential scan of 1.27M rows — measured at about 8
    // minutes on the production host — and it ran twice, once here and once after the pull, for
    // no purpose beyond printing a number. `reltuples` is what the planner itself trusts, is
    // within a fraction of a percent at this size, and returns immediately.
    //
    // `added` is no longer derived from the difference between the two, which was wrong as well
    // as slow: a pull takes hours, and `etg-dump-sync`, the content backfill and the hotel-code
    // upserts all write to this table meanwhile, so every row they inserted was being counted as
    // one this job added. It is now counted where it happens, per page.
    const [{ count: before }] = await sql<{ count: number }[]>`
        SELECT reltuples::bigint AS count FROM pg_class WHERE relname = 'hotel_content'
    `;
    console.log(`[otv-sync] hotel_content holds about ${Number(before).toLocaleString()} rows`);

    // Unlogged and rebuilt each run: it is scratch space for one sync, worth nothing after it,
    // and not worth writing to the WAL on the way. Staged in the database rather than a Set in
    // this process so memory stays flat whether the portfolio holds one million or ten.
    if (!dryRun) {
        await sql`CREATE UNLOGGED TABLE IF NOT EXISTS otv_portfolio_seen (hotel_id TEXT PRIMARY KEY)`;
        await sql`TRUNCATE otv_portfolio_seen`;
    }

    let token: string | null = null;
    let page = 0, seen = 0, added = 0;
    let complete = false;

    while (page < maxPages) {
        page++;
        const res: any = await tgxGraphQL(
            PORTFOLIO_QUERY,
            { criteria: { access: cfg.accessCode, maxSize: pageSize }, ...(token ? { token } : {}) },
            180_000,
        );

        const list   = res?.data?.hotelX?.hotels;
        const edges  = list?.edges ?? [];
        const hotels = parsePortfolioPage(edges);
        seen += hotels.length;

        if (hotels.length > 0 && !dryRun) added += await writePage(sql, hotels);

        token = list?.token ?? null;
        if (page % 50 === 0 || !token) {
            console.log(`[otv-sync] page ${page}: ${seen.toLocaleString()} hotels seen (${minutes()} min)`);
        }
        // No token means the supplier has shown us the whole portfolio. That, and only that,
        // earns the right to say a hotel is missing from it.
        if (!token) { complete = true; break; }
    }

    if (dryRun) {
        console.log(`[otv-sync] dry run: ${seen.toLocaleString()} hotels across ${page} pages, nothing written`);
        return {
            accessCode: cfg.accessCode, dryRun, pages: page, seen,
            before: Number(before), after: Number(before), added: 0, delisted: 0,
            complete, minutes: minutes(),
        };
    }

    // Not a second scan: what the table held, plus what this job actually put in it.
    const after = Number(before) + added;
    console.log(`[otv-sync] ${added} new, ${seen.toLocaleString()} seen`);

    if (!complete) {
        // The guard that matters. A pull that stopped early has not seen the rest of the
        // portfolio, and letting it mark the unseen as absent would delist most of the
        // catalogue on one network blip. Everything written above still stands.
        console.warn(`[otv-sync] stopped after ${page} pages without reaching the end — `
                   + `skipping delisting, since an incomplete pull cannot tell absent from unseen`);
        return {
            accessCode: cfg.accessCode, dryRun, pages: page, seen,
            before: Number(before), after: Number(after), added,
            delisted: 0, complete, minutes: minutes(),
        };
    }

    // Only OTV's own hotels. An OTV pull is evidence about OTV's inventory and nothing else,
    // and ETG supplies hotels OTV never carried.
    const delisted = await sql`
        UPDATE hotel_content h
           SET delisted_at = now()
         WHERE h.content_source = 'tgx'
           AND h.delisted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM otv_portfolio_seen s WHERE s.hotel_id = h.hotel_id)
    `;

    console.log(`[otv-sync] delisted ${delisted.count} hotels no longer in the portfolio`);
    console.log(`[otv-sync] done in ${minutes()} min`);

    return {
        accessCode: cfg.accessCode, dryRun, pages: page, seen,
        before: Number(before), after: Number(after), added,
        delisted: delisted.count, complete, minutes: minutes(),
    };
}
