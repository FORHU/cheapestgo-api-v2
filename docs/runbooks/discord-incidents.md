# Discord incident delivery

CheapestGo sends repeated API and supplier failures through Prometheus and Alertmanager. An independent HTTPS probe watches the storefront, API health, database readiness and staff login every 30 seconds. Two failed checks open an availability incident. The next healthy check posts recovery. Alert openings mention the on-call role. The receiver remembers delivered transitions in a Docker volume and retries failed posts. Delivery is at least once across a crash between a successful Discord post and the local state write.

## Set the destinations

Make a private errors channel and create a webhook in **Edit Channel → Integrations → Webhooks**. Copy the on-call role ID from Discord Developer Mode. Members need channel access and the webhook must be able to mention the role. Use a different webhook for staging. Store `DISCORD_ERRORS_WEBHOOK_URL` with the two activity webhooks in the matching GitHub environment and set `DISCORD_ON_CALL_ROLE_ID` as an environment variable. The manual **Verify Discord channels** workflow uses these values for its three labeled test posts.

On the monitoring host and the independent probe host, supply the webhook and role as secret files. Run in bash as the operator responsible for Docker, using the corresponding environment's values. GitHub environment secrets are write-only. Docker reads these files locally at startup. For rotation, recreate the services with the new files and keep the state volumes.

```bash
export DISCORD_ENVIRONMENT=production
export DISCORD_SECRET_DIR=/etc/cheapestgo-discord/production
sudo install -d -m 0700 "$DISCORD_SECRET_DIR"
read -rsp 'Errors webhook URL: ' webhook; echo
printf '%s' "$webhook" | sudo tee "$DISCORD_SECRET_DIR/errors" >/dev/null
unset webhook
read -rp 'On-call role ID: ' role
printf '%s' "$role" | sudo tee "$DISCORD_SECRET_DIR/role" >/dev/null
sudo chmod 0600 "$DISCORD_SECRET_DIR"/{errors,role}
```

## Start delivery

1. On the monitoring host, provision the existing stack per `monitoring/README.md`. Keep `MONITOR_KEYS` and `MONITOR_DATA` set. With the two Discord variables exported, `python3 monitoring/persistent.py up -d` includes the incident receiver. For a disposable staging installation use `docker compose -f monitoring/compose.yml -f monitoring/discord.yml up -d`. The private receiver accepts Alertmanager events and sends only fixed titles, provider names and status to Discord. Recreating the receiver preserves deduplication state.
2. Connect the API to its monitored collector. Set GitHub environment variables `TELEMETRY_ENDPOINT` (a private HTTPS collector endpoint reachable from the API container) and `TELEMETRY_CERT_HOST_DIR` (the absolute path to its `api` client identity on the API host). The API deployment mounts that directory read-only. The collector certificate must cover the endpoint name. For a collector on another machine, route its private mTLS ingestion endpoint to the API network. Confirm the two counters in `monitoring/rules/discord.yml` appear with `brand="cheapestgo"` and the correct `environment`. The default rules require five server errors or three failures of a particular travel supplier within five minutes, sustained for one minute. Edit the mounted rules and send `SIGHUP` to Prometheus to change thresholds.
3. On an always-on Docker host separate from the production application and its monitoring stack, provision only the errors webhook and role files above. From the repository run `docker compose -f monitoring/discord-probe.yml up -d`. Check `docker compose -f monitoring/discord-probe.yml ps`. It requires outbound HTTPS and a persistent local Docker volume. It keeps working when the API, its database or the monitoring host goes down. The probe reports public availability and does not require staff credentials.

## Verify and release

Use `DISCORD_ENVIRONMENT=staging` and staging webhooks first. Exercise supplier and API failure thresholds in the staging stack, reopen the same group and verify one opening and one recovery. Verify the off-host probe by stopping the isolated test target, restoring it, and checking delivery with the application unavailable. Subscriber notification settings affect whether Discord shows a device notification. Have a role member verify receipt from another account.

Once the workflow is on `main`, run the three-channel smoke test against the selected secrets. It posts one explicitly labeled message to each channel. Chats and errors exercise the urgent role mention. Each message links to an authenticated staff entry point.

```bash
gh workflow run discord-smoke.yml -R FORHU/cheapestgo-api-v2 --ref main -f environment=staging
gh workflow run discord-smoke.yml -R FORHU/cheapestgo-api-v2 --ref main -f environment=production
```

During initial staging review, the same test can run from the staging checkout with `python3 monitoring/discord_incidents.py smoke` and the three staging webhook environment variables, role ID, and `DISCORD_ENVIRONMENT=staging`. Review the production smoke with an on-call member after release. To disable, stop the independent probe and receiver and restore the base Alertmanager configuration. Existing booking and chat delivery is controlled by its own two webhooks.
