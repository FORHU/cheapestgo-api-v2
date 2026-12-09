-- migrate:up transaction:false
--
-- The index /cron/fill-dest-cache has been living without.
--
-- Its query groups 1.27M rows by `lower(city)` with no index to group on, so Postgres reads the
-- whole table every time. On the production host that never finished: on 2026-12-09 five
-- generations of it were found running at once, the oldest for **two days**, each with parallel
-- workers, all competing for the same IO. The job is scheduled every two hours, so a run that
-- cannot finish in two hours is overtaken by the next one and the pile only grows.
--
-- What it cost was not confined to that job. The portfolio sync was measured stalled at zero
-- rows a minute behind them, and a plain `count(*)` on this table — the one the sync used to do
-- twice a run — took nine minutes. Cancelling those backends moved the sync from 0 to 1,000
-- rows a minute immediately.
--
-- `transaction:false` because CREATE INDEX CONCURRENTLY cannot run inside one, and CONCURRENTLY
-- because this table is read by every hotel search: a plain CREATE INDEX takes an ACCESS
-- EXCLUSIVE lock and would stop the storefronts for as long as it took to build.
--
-- IF NOT EXISTS so a re-run after an interrupted build is harmless. Note that an interrupted
-- CONCURRENTLY build leaves an INVALID index behind, which this will then skip — if the planner
-- still ignores the index afterwards, check for one:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
CREATE INDEX CONCURRENTLY IF NOT EXISTS hotel_content_lower_city_idx
    ON hotel_content (lower(city))
    WHERE city IS NOT NULL AND city <> '';

-- migrate:down transaction:false
DROP INDEX CONCURRENTLY IF EXISTS hotel_content_lower_city_idx;
