# The two `lower(city)` indexes on `hotel_content`

Both exist, both are used, and they are not duplicates. If you are here because one looks
redundant, read the table before dropping it.

| Index | Shape | Serves | Created by |
|---|---|---|---|
| `hotel_content_city_lower_idx` | `(LOWER(city), LOWER(country))`, 39 MB | `DestinationsRepository.findCityCoverage` — every autocomplete that returns a place | migration `20261127000002` |
| `hotel_content_lower_city_idx` | `(lower(city)) WHERE city IS NOT NULL AND city <> ''`, 20 MB | nothing proven, since the `NOT EXISTS` fix below | by hand, 2026-12-09 |

`findCityCoverage` also selects `LOWER(country)`, so only the composite can answer it from the
index alone. That one is earning its keep and should stay.

The partial index is a different matter, and the honest answer changed twice in one morning:

1. Its scan count read as dead weight — 2 against the composite's 1200 — until you notice
   `fill-dest-cache` runs `0 */2 * * *`, so two scans was every run there had been.
2. It was then confirmed in use: the quadratic plan below chose
   `Parallel Index Scan using hotel_content_lower_city_idx`.
3. After `NOT EXISTS` replaced `NOT IN`, the planner stopped using it. A hash anti-join needs
   every qualifying row, and a `Parallel Seq Scan` of the heap priced better than any index path.

So its only demonstrated use was propping up a plan that no longer exists. It is 20 MB plus
write overhead on a table taking roughly 1.28M upserts a night, and it was left in place rather
than dropped in the same hour it was built — a third reversal on thin evidence is worse than a
small index. Before deciding, `VACUUM (ANALYZE) hotel_content` and re-check: an index-only scan
needs a current visibility map, and this table is written continuously, so a stale map is the
likeliest reason the index path lost. If the plan still prefers a seq scan afterwards, drop it.

## What actually made `fill-dest-cache` run for two days

Not a missing index. The query read:

```sql
AND lower(hc.city) NOT IN (SELECT city_key FROM tgx_destination_cache)
```

PostgreSQL never rewrites `NOT IN (subquery)` as an anti-join. It hashes the subquery result
while that fits `work_mem`, and otherwise falls back to a `Materialize` node rescanned once per
outer row. `tgx_destination_cache` passed 458k rows, the hash stopped fitting, and the plan
became roughly 267k x 458k comparisons — `EXPLAIN` priced it at 4.9 billion.

On 2026-12-09 five generations of that query were found running at once, the oldest for two
days, starving the database: the portfolio sync sat at zero rows a minute behind them and a
plain `count(*)` on the table took nine minutes.

`NOT EXISTS` is a real anti-join node, which the planner can hash or merge and spill to disk.
That is the fix, and it is in `cron.route.ts`.

Measured on production, same query, minutes apart: cost **4,913,529,473** before,
**813,212** after — a `Parallel Hash Anti Join` over a parallel scan of each side.

Two things that were tried first and were **not** the fix, recorded so nobody credits them:

- **The partial index.** An index cannot help a plan whose cost is a per-row rescan of another
  table; it only made the doomed plan's outer scan cheaper. See the note above on whether to
  keep it.
- **`statement_timeout = 1800000` on `cheapestgo_admin`.** This shortened the failure from two
  days to thirty minutes. The query still did not return, so the job resolved nothing while it
  was broken; what the timeout bought was keeping one broken job from starving every other one.

## What it cost, which is less than it looks

Worth stating plainly, because the cost figures invite an overestimate. On 2026-12-09, the first
run after the fix queued **2 cities**: `tgx_destination_cache` held 458,275 rows and the backlog
was two. The route's own comment — "every 1-2 hours until gap is closed, then daily" — describes
a gap that is closed.

So the damage was the database contention, not missing destinations. The quadratic plan was
spending two days of parallel workers to discover that there was almost nothing to do, and that
is what starved the portfolio sync and made `count(*)` on `hotel_content` take nine minutes.

That also means the schedule is now the waste: `0 */2 * * *` is twelve parallel scans of 1.28M
rows a day to find zero or two cities.

## Building an index on this table

For the next one, because this is the part that was genuinely hard-won.

`CREATE INDEX CONCURRENTLY` cannot run inside a transaction and, on this table, takes longer
than the deploy's SSM poll window. Shipped as a migration on 2026-12-09, it failed the deploy
with `Error: deploy InProgress` while Postgres carried on building in the background — so the
release was blocked by an index that was, in fact, working. A plain `CREATE INDEX` is not the
answer either: it takes an `ACCESS EXCLUSIVE` lock and every hotel search reads this table.

So: by hand, once, in a quiet window. Pick a time when the portfolio sync is **not** running —
`CONCURRENTLY` waits for every transaction that can see the table, so a continuous writer makes
the build crawl.

```bash
sudo docker exec cheapestgo-v2-cron ps -o args | grep otv-portfolio-sync   # must be empty
```

The role's 30-minute `statement_timeout` will cancel the build. Lift it for the session and put
it back afterwards:

```sql
ALTER ROLE cheapestgo_admin SET statement_timeout = 0;
-- then, from a session that will outlive your shell, the CREATE INDEX CONCURRENTLY
ALTER ROLE cheapestgo_admin SET statement_timeout = 1800000;
```

`ALTER ROLE` applies to new sessions only, so reconnect between these and the build.

## Afterwards, always

A cancelled or interrupted `CONCURRENTLY` build leaves an **invalid** index. The planner ignores
it, and `IF NOT EXISTS` then skips creating a real one — so a retry silently does nothing.

```sql
SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE NOT indisvalid;
```

Drop anything listed before retrying.
