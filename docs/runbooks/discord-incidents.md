# Connect the support team's Discord server

Create one incoming webhook in each private text channel using **Edit Channel → Integrations → Webhooks → New Webhook**. Give the on-call role access to all four channels and enable mentions for it. Get its ID from Discord Developer Mode.

| Channel | Destination | GitHub environment secret in `FORHU/cheapestgo-api-v2` |
|---|---|---|
| `#cheapestgo-global` | Global bookings, storefront, API and supplier incidents | `production` → `DISCORD_BOOKINGS_WEBHOOK_URL` |
| `#airanggo-kr` | AirangGo bookings, storefront, API and supplier incidents | `production-airanggo` → `DISCORD_BOOKINGS_WEBHOOK_URL` |
| `#support` | Brand-labeled chat notifications with links to the shared staff console | Set the same `DISCORD_CHATS_WEBHOOK_URL` in both environments |
| `#platform-alerts` | Shared staff login and database outages | `production` → `DISCORD_PLATFORM_WEBHOOK_URL` |

Set `DISCORD_ON_CALL_ROLE_ID` as a variable in both production environments. For staging, use four private test webhooks and a test role. The `staging` environment uses the same three secret names as `production`, plus `DISCORD_AIRANGGO_BOOKINGS_WEBHOOK_URL` for the Korean brand. Booking and chat workers read their environment's credentials when the API deploys.

## Run the monitors

1. On each API deployment set `TELEMETRY_ENDPOINT` to its private HTTPS collector. The host reads the API client certificate, key and CA from `/srv/cheapestgo-monitoring/keys/api` by default. Set `TELEMETRY_CERT_HOST_DIR` if the host keeps them elsewhere. Redeploy and check that `cheapestgo_api_server_errors_total` has separate `cheapestgo` and `airanggo` series with `environment="production"`. In the infrastructure observer environment file set `MONITOR_ENVIRONMENT=production` so the server-error rules can identify failures coinciding with a shared database outage. Use `staging` for its test instance.
2. On the monitoring host and the independent probe host, create a private directory with mode `0700`. Use files named `cheapestgo` and `airanggo` for the two brand webhook URLs and `role` for the shared on-call role ID. On the probe host also create `platform` with the `#platform-alerts` webhook URL. Give files mode `0600` and place only the value in each. The support webhook belongs to the API. The monitoring machines read their files directly. Updating a GitHub secret also requires rotating the corresponding files.
3. On the monitoring host provision the stack described in `monitoring/README.md`. Keep `MONITOR_DATA` and `MONITOR_KEYS` set and export `DISCORD_ENVIRONMENT=production` and `DISCORD_SECRET_DIR` with the directory above. Run `python3 monitoring/persistent.py up -d`. The private Alertmanager receiver posts sustained API errors and provider failures to the affected brand channel. Five API errors or three failures from the same supplier within five minutes, sustained for one minute, trigger a notification. The server-error rule suppresses error bursts during a measured shared database outage.
4. On one always-on Docker host outside the application and monitoring stack, export the same environment and its local `DISCORD_SECRET_DIR`. Run `docker compose -f monitoring/discord-probe.yml up -d`. This single process checks both production storefronts and their serving API brands, plus the shared staff login and database readiness. To check the shared database it uses the first reachable brand API, with the other as a fallback. If neither API can return a database observation, the probe retains the last known incident state. Staging has one public storefront.

Two consecutive failed checks open a probe incident. One successful check sends a quiet recovery. A separate state volume for the probe and the receiver persists their delivered transitions across restarts. Recreate the services after rotating a webhook and retain the volumes. Delivery can repeat if a process stops just after Discord accepts a post and before its local state write.

## Verify delivery

After deployment, read `/api/v2/health` on each public domain. `https://cheapestgo.com/api/v2/health` should return `"brand":"CheapestGo"` and `https://airanggo.com/api/v2/health` should return `"brand":"AirangGo"`. If the latter identifies CheapestGo, the public `/api/v2/` route needs to point to `airanggo-v2-api` on port 4042. Verify both domains before enabling production capture.

Run the workflow against staging first. After release, repeat for production. Each run sends exactly one labeled synthetic message per configured channel. Support and platform smoke messages exercise role mentions. Have a member of the on-call role verify receipt. Once the workflow is available on the default branch, run it with:

```sh
gh workflow run discord-smoke.yml -R FORHU/cheapestgo-api-v2 --ref staging -f environment=staging
gh workflow run discord-smoke.yml -R FORHU/cheapestgo-api-v2 --ref main -f environment=production
```

Before the workflow is available on the default branch, run the smoke script from a staging checkout with the `staging` secrets supplied to the shell:

```sh
export DISCORD_ENVIRONMENT=staging
DISCORD_BRAND=cheapestgo python3 monitoring/discord_incidents.py smoke
DISCORD_BRAND=airanggo python3 monitoring/discord_incidents.py smoke
```

For an end-to-end staging test, send a test customer message and open its Discord link in the staff console. A second message before the agent replies should produce no additional notification. On disposable infrastructure, interrupt one storefront and then the shared database separately. Check the affected channel for one opening and one recovery each. To disable incident delivery, stop the independent probe and restore the base Alertmanager configuration. Booking and chat delivery is controlled by the activity webhooks.
