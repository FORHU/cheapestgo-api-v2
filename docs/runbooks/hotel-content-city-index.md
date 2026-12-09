# Creating `hotel_content_lower_city_idx`

`/cron/fill-dest-cache` groups 1.27M rows by `lower(city)` with no index to group on. On
2026-12-09 five generations of that query were found running at once, the oldest for two days,
starving everything else on the database — the portfolio sync sat at zero rows a minute behind
them, and a plain `count(*)` on the table took nine minutes.

The index is the fix. It is **not** a migration, and this file is why.

## Why it is not a migration

`CREATE INDEX CONCURRENTLY` cannot run inside a transaction and, on this table, takes longer
than the deploy's SSM poll window. It was shipped as a migration once, on 2026-12-09, and the
deploy failed with `Error: deploy InProgress` while Postgres carried on building in the
background — so the release was blocked by an index that was, in fact, working.

A plain `CREATE INDEX` is not the answer either: it takes an `ACCESS EXCLUSIVE` lock, and every
hotel search reads this table.

So it is created by hand, once, in a quiet window.

## Doing it

Pick a time when the portfolio sync is **not** running — `CONCURRENTLY` waits for every
transaction that can see the table, so a continuous writer makes the build crawl.

```bash
sudo docker exec cheapestgo-v2-cron ps -o args | grep otv-portfolio-sync   # must be empty
```

The role carries `statement_timeout = 1800000` (30 min), which will cancel the build and leave
an invalid index behind. Lift it for the session, and put it back afterwards.

```sql
ALTER ROLE cheapestgo_admin SET statement_timeout = 0;
```

Then, from a session that will outlive your shell:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS hotel_content_lower_city_idx
    ON hotel_content (lower(city))
    WHERE city IS NOT NULL AND city <> '';

ALTER ROLE cheapestgo_admin SET statement_timeout = 1800000;
```

## Afterwards, always

A cancelled or interrupted `CONCURRENTLY` build leaves an **invalid** index. The planner ignores
it, and `IF NOT EXISTS` will then skip creating a real one — so a retry silently does nothing.

```sql
SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE NOT indisvalid;
DROP INDEX CONCURRENTLY hotel_content_lower_city_idx;   -- only if it is listed above
```
