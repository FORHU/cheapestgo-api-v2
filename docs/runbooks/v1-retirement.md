# Retiring v1

v1 (`FORHU/cheapest-go-app`) no longer serves traffic. This records what was done,
what is left, and — the part that matters in an incident — what a "rollback to v1"
actually is, because it is not what the ECR images suggest.

## There is no rollback to v1

Restoring a v1 image is not a rollback, and reaching for one under pressure will
cost time. Three reasons, in the order you would hit them:

1. **The image will not run on the box you reach for.** v1's images are amd64
   only. A pull on the Graviton dev host fails with
   `no matching manifest for linux/arm64/v8 in the manifest list entries`, which
   reads like a corrupt image and is not. The production box is a t3.medium
   (x86_64) — that is the only reason v1 ever ran there.
2. **It would not be isolated.** Both v1 `.env` files point `DATABASE_URL` at
   `cheapestgo-production-cheapestgo-postgres…rds.amazonaws.com` — the live RDS
   v2 uses now. Starting v1 points 2026-11-10 code at today's database.
3. **The schema has moved past it.** Thirteen migrations landed after v1's last
   image was built, including `role_permissions`, `audit_log_fields`,
   `staff_invitations`, `staff_mfa_sessions`, `support_manager`,
   `support_escalations` and `staff_refunds`. v1 knows none of them. Its
   scheduler would also run against that same database, competing with v2's cron
   sidecar.

**If you genuinely need v1 code, rebuild it from git.** Every ECR tag is a commit
SHA — `51968880efda`, `aa22c909a12f`, `a696ac63e097`, `cron-7c1e24f7b181` — and
all of them are still in `FORHU/cheapest-go-app`, whose `CI` workflow still runs.
The images are a build cache, not the last copy.

## What has been done

- `Deploy to Production` and `Deploy AirangGo` are `disabled_manually`. Every v1
  cron workflow was already disabled. Only `CI` remains active, and it does not
  deploy. Re-enabling is one click if ever needed.
- v1's containers and local images were pruned from the production box.
- app-v2 no longer builds or runs a staff container (api-v2#197). Note that
  `deploy-prod.yml` calls `deploy-dev.yml` with `environment: production`, so
  that fix covers both environments from one file.

## Configuration: the only irreplaceable thing

`/opt/cheapestgo-app/.env` and `/opt/airanggo/.env` hold 52 keys and were never
in Parameter Store. Before those directories are deleted, the values below need
capturing — everything else is accounted for.

Diffed on 2026-12-10 against the four running v2 production containers, by key
name only:

| v1 key | Disposition |
|---|---|
| 13 × `NEXT_PUBLIC_*` | Build-time for v2 — inlined into the bundle from GitHub Actions vars. Absence from `printenv` is expected, not a gap. |
| `RATEHAWK_API_KEY`, `RATEHAWK_KEY_ID` | Covered. api-v2 falls back to `ETG_API_KEY` / `ETG_KEY_ID`, both present. Same supplier credential, two names. |
| `TRAVELGATEX_CLIENT`, `_SUPPLIER`, `_CONTEXT`, `_ENDPOINT_URL` | Covered by correct hardcoded defaults (`forhuinc`, `OTV`, `OTV`, `https://api.travelgate.com`) in `adminTravelgatex.service.ts` and `adminSettings.service.ts`. Configured nowhere, so a supplier change means a code change. |
| `OTV_CREDIT_UTILIZATION_ALERT_PCT`, `OTV_DEADLINE_ALERT_HOURS` | Sane defaults (0.8, 48). |
| **`OTV_CREDIT_LIMIT`** | **Capture.** Unset in v2, which silently disabled the credit monitor — see api-v2#224. |
| **`MYSTIFLY_BASE_URL`** | **Capture.** v1's live Mystifly host. v2 deliberately defaults to the demo host (`mystifly.ts`: "Also the default, so an unconfigured environment cannot reach live"), so this is not a v2 bug — but the live value exists only here. |
| **`CF_ORIGIN_SECRET`** | **Capture.** api-v2 never reads it. Origin protection that existed under v1 does not exist under v2. |
| **`INTERNAL_SECRET`** | **Capture.** api-v2 never reads it. v1 is the only copy. |

Those `.env` files are also where the leaked `CRON_SECRET` and
`GOOGLE_CLIENT_SECRET` values live. Rotate rather than copy them forward.

## What is left

- Capture the four values above (api-v2#196).
- Delete ECR `cheapestgo-prod` (364 images, ~42 GB) and `geomeego` (221 images,
  ~33 GB), roughly $7.60/month, recording their digests first (api-v2#198).
- Remove `/opt/cheapestgo-app` and `/opt/airanggo` (api-v2#198).
