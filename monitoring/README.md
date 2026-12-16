# API monitoring

**Deployment status.** The Compose collection and storage stack in this directory is retained for isolated tests and reference. The deployed alert paths are the SQL evaluator and the off-host GitHub probe. The standalone API console works independently. [Operating alerts](../docs/runbooks/alerts-and-incidents.md)

Only records projected by `src/lib/observability/events.ts` are eligible for central collection. Static event names and bounded numbers are the schema. The exporter must never attach Express requests, logger messages, exceptions, stdout, Docker logs or database audit rows. Add a projection and marker regression before adding a field. Privileged actions stay in `admin_audit_log` under its existing access and retention policy.

## Monitoring on a standalone API instance

When the API starts without a telemetry endpoint, reader origin, configured certificate directory or mounted monitoring identity, staff monitoring uses observations from that API process. This mode starts automatically for each brand. API routes, status codes, durations, supplier outcomes and correlated events use the same field allowlist as the central reader. The process retains up to 1,000 recent events. Queries cover at most 24 hours, and a restart clears this history. Process memory and CPU are sampled once per minute. Host metrics and traffic from other processes require a connected reader.

The staff console evaluates two local checks on refresh. A failed database readiness probe or at least five HTTP 5xx responses during the past five minutes activates the corresponding check. If recent events cover only part of the five minutes, the error check can detect five observed failures but otherwise reports insufficient history. These checks have no external notification delivery.

## Start an isolated acceptance stack

On Linux with Docker Compose v2, Python 3 and OpenSSL, create credentials in a **new** absolute directory on a restricted volume. Use a root shell for provisioning. Add only the API service account to supplementary GID 19091 when mounting its own `api` directory. Each service receives its own private key. Keep the CA private key offline after issuance. Certificates expire after 90 days. Provision a fresh directory and roll all participants to rotate the trust root.

```sh
export MONITOR_KEYS=/srv/cheapestgo-monitoring/keys
python3 monitoring/provision.py "$MONITOR_KEYS"
docker compose -f monitoring/compose.yml up -d
docker compose -f monitoring/compose.yml ps
docker compose -f monitoring/compose.yml down
```

`GRAFANA_PORT` (13000) publishes on host IPv4 loopback. `OTLP_PORT` (14318) and `QUERY_PORT` (18443) also default to loopback. Use SSH forwarding for remote operator access. Trust `grafana/ca.pem` locally and sign in as `admin` using `grafana/admin-password`. The OS enforces service CPU, memory, PID and write limits in Compose. Writable stores in this acceptance profile use size-limited tmpfs and disappear at stop. Docker diagnostic logs rotate at two 2 MiB files per service. The collector is stateless. Its HTTPS listener verifies a client certificate. The API container may join only `cheapestgo-monitoring_ingest` and send to `https://collector:4318` with its dedicated client certificate. Operator traffic, OTLP and all cross-container connections use TLS. Grafana queries require its password. The private backend network is separate from the booking network. No application service is part of this project.

## Persistent storage and retention

Production uses `python3 monitoring/persistent.py up -d` with Compose v2.24.4 or newer. Set `MONITOR_DATA` to the absolute parent of five independently mounted encrypted Linux filesystems, and `MONITOR_KEYS` as above. Use LUKS volumes directly or bounded LVM volumes above LUKS. Mount them before starting the stack. Inside each encrypted mount create a `data` directory owned by the UID in the table below. The bind source exists only while the encrypted filesystem is mounted. Docker automatic restart is disabled on the persistent profile so it cannot skip the storage preflight after reboot. Configure the host service manager to run the wrapper after the required mounts are active. For supervised operation run `persistent.py up --abort-on-container-exit` in the foreground with a restart policy in the service manager. The wrapper rejects plain devices, shared devices, missing mounts and filesystems over the configured ceiling. Keep the mount units required by the service manager and stop the stack before maintenance on a volume. The collector has no persistent state. Back up the LUKS headers and escrow keys separately.

| Store | Max filesystem | Owner UID | Retention variable and default |
|---|---:|---:|---|
| Prometheus | 8 GiB | 65534 | `METRIC_RETENTION=14d` |
| Loki | 16 GiB | 10001 | `LOG_RETENTION=168h`, minimum 24h |
| Tempo | 8 GiB | 10001 | `TRACE_RETENTION=48h` |
| Grafana | 2 GiB | 472 | SQLite configuration |
| Alertmanager | 1 GiB | 65534 | Silence and notification state |

Override an individual ceiling with `<STORE>_CAP_GIB`, for example `LOKI_CAP_GIB`. Retention is asynchronous during compaction. Budget room for WALs, indexes and compaction. The store stops accepting writes at its filesystem boundary. Audit rows retain their database policy. `TRACE_SAMPLE_PERCENT` defaults to 10. The collector takes a decision after 2s, batches up to 512 items, and limits in-flight traces to 4096. At shutdown an in-memory batch can be lost.

**Loss and capacity.** In Prometheus inspect the `otelcol_processor_tail_sampling` family for false sampling decisions and early eviction. Inspect `otelcol_receiver_refused_*`, `otelcol_exporter_send_failed_*` and `otelcol_exporter_enqueue_failed_*` for backpressure or failed delivery. Collector self-metrics are scraped every 15 seconds. An unavailable collector leaves a gap. Compare filesystem occupancy and ingest/egress over a full retention and compaction cycle. If projected use passes 70% of the filesystem, shorten retention or lower sampling and observe the following compaction. To enlarge, back up, resize the encrypted volume and filesystem, update its cap, and rerun the preflight. Run `python3 monitoring/capacity.py` on a disposable stack to repeat the pilot workload.

**Backup and restore.** Run `persistent.py stop` with the same environment. Snapshot all five filesystems and the provisioning configuration together, or copy them with an encrypted, ownership-preserving backup. Store credentials separately. Restart with `persistent.py up -d`. Restore into five fresh encrypted mounts with the same UIDs and ceilings, use the matching image versions and configuration, then run the preflight and start. Check Grafana login, query a known historical metric, log and trace, and inspect Alertmanager silences before swapping traffic.

**Upgrade.** Save a consistent backup and record the six image tags. Restore to an isolated host, update one pinned version at a time, and check TLS, ingestion, historic queries, sampling and disk headroom there. Repeat on the target. If a format migration fails, restore the complete pre-upgrade snapshots with their original images before restarting.

**Measured pilot, 10 December 2026.** After warm-up, a local six-container stack accepted 1,200 health-shaped requests' telemetry at 20 per batch, one batch per second. Each request supplied one log and one span, with one cumulative metric point per batch and 10% trace sampling. After flushing Loki and Tempo, `du -sk` grew by 160 KiB in Prometheus, 352 KiB in Loki and 316 KiB in Tempo. Grafana and Alertmanager were unchanged. These allocated-block measurements include WAL and index work and are specific to the pilot mix. Collect a full retention cycle on the target before sizing booking traffic from them.
## Prove the first request

Set `TELEMETRY_ENDPOINT=https://collector:4318` and `TELEMETRY_CERT_DIR=/run/monitoring` for the API process. Mount only its `api` credential directory there, join the private ingest network, then restart the API. The internal `monitoring-reader` proxy accepts only the API client certificate identity and named GET paths for Loki, Tempo, Prometheus, and Alertmanager. Provision its server/client certificate when upgrading an existing stack. The staff browser only calls the API. Managed deployments take `TELEMETRY_ENDPOINT` and `MONITORING_QUERY_ORIGIN` from the target GitHub environment and mount `/srv/cheapestgo-monitoring/keys/api` read-only on the API host. For the local Compose topology use `https://collector:4318` and `https://monitoring-reader:8443`. For a separate monitoring host, provision with `MONITOR_PRIVATE_DNS` set to its private DNS name, set `MONITOR_LISTEN_IP` to its private interface, allow the API host to reach the two TLS ports, and use `https://<private-name>:14318` and `https://<private-name>:18443` respectively. Keep the Grafana and storage listeners private to the stack. Leaving the endpoint unset disables export. The booking path never waits for telemetry delivery. Per-process buffers cap at 256 log records and 256 spans. Export failures and buffer drops are counted by signal in `cheapestgo_telemetry_dropped_total` once connectivity returns.

On an existing installation run `python3 monitoring/datasources.py "$MONITOR_KEYS"` before recreating Grafana. Fresh provisioning already renders the three authenticated datasource definitions. In Grafana open **CheapestGo API health**, paste the response's `X-Request-ID` in the Request ID field, expand the log, and follow TraceID. Prometheus stores trace links in exemplars, keeping IDs out of time-series labels. The metric carries one exemplar per flush and steady-state traces follow the sampler.

For an acceptance run, set `TRACE_SAMPLE_PERCENT=100`, recreate the collector, and send a single request through the target API. `MONITOR_KEYS` points to the local monitoring credentials. `GRAFANA_URL` defaults to `https://localhost:13000`, reachable through an SSH tunnel. `API_BASE_URL` is the origin without `/api/v2`. Run `python3 monitoring/verify-request.py` during a quiet interval and keep the printed IDs as evidence. Restore the normal sampling percentage after the test.

## Host, container and database health

`GET /api/v2/health` reports process liveness. `GET /api/v2/health/ready` returns 200 after `SELECT 1` succeeds or 503 when the application cannot use its PostgreSQL connection. Results are shared for five seconds. A public caller waits at most 1.5s and concurrent probes use a single bounded transaction. Redis is an optional cache for this API.

On the Linux Docker host, install Python 3, Docker CLI and `psql`. Install `cheapestgo-observer.service` and `.timer` into `/etc/systemd/system`, and put the checkout in `/opt/cheapestgo-api` or adjust `ExecStart`. Create the `cheapestgo-monitor` host account and grant access to Docker. Docker group membership is privileged. Restrict modification of the script, unit and environment file to the host administrator. The observer reads selected Linux counters and container statistics locally and sends OTLP over loopback mTLS. No Docker socket is exposed over the network or mounted into Grafana.

Create `/etc/cheapestgo-monitoring/observer.env` and set these values for the host. Install the three files from the provisioned `observer` directory into `MONITOR_CLIENT_DIR`, readable only by the observer. Keep the key parent accessible to the service account. Store the database credential in a mode-0600 pgpass file owned by the service account. Configure a dedicated database login with `CONNECT` and access to count `pg_catalog.pg_stat_activity`. For remote databases set `sslmode=verify-full` and the CA path in the libpq service definition.

```ini
MONITOR_HOST_ID=booking-api-1
MONITOR_CONTAINERS=cheapestgo-api-v2-api-1,cheapestgo-api-v2-db-1
MONITOR_FILESYSTEMS=/,/srv/cheapestgo-monitoring/data/loki
MONITOR_CLIENT_DIR=/etc/cheapestgo-monitoring/observer
PGSERVICE=cheapestgo-observer
PGSERVICEFILE=/etc/cheapestgo-monitoring/pg_service.conf
PGPASSFILE=/etc/cheapestgo-monitoring/pgpass
PGCONNECT_TIMEOUT=2
PGOPTIONS="-c statement_timeout=1500"
```

`MONITOR_CONTAINERS` is an explicit list of up to 32 exact names. `MONITOR_FILESYSTEMS` defaults to `/`. `MONITOR_INTERFACES` optionally selects interfaces instead of the default-route interfaces. Run `systemctl daemon-reload` and `systemctl enable --now cheapestgo-observer.timer`. Each cycle reports CPU time, memory, filesystem space, network counters, container state, CPU and memory usage, database connections, availability and probe duration. The database measurement runs a SQL query with a three-second client deadline. In Grafana Explore use `cheapestgo_database_available`, `cheapestgo_container_running`, or `rate(cheapestgo_host_cpu_seconds_total[2m])`. A missing sample stream also warrants investigation. The timer's exit status and the service journal report observer failures.

## Check a disconnected production Staff Console

Audit Logs and error groups read PostgreSQL. Request traffic, traces, host metrics and active alerts require the private monitoring stack. A successful booking API readiness check verifies the API's database connection.

From an SSM shell on the booking host, inspect the running APIs. These commands print only readiness status and configuration presence.

```sh
for port in 4041 4042; do
    curl -sS --max-time 4 -o /dev/null -w "API port $port readiness %{http_code}\n" "http://127.0.0.1:$port/api/v2/health/ready"
done
for api in cheapestgo-v2-api airanggo-v2-api; do
    echo "$api"
    sudo docker exec "$api" sh -c '
        test -n "$TELEMETRY_ENDPOINT" && echo "Exporter configured" || echo "Exporter missing"
        test -n "$MONITORING_QUERY_ORIGIN" && echo "Reader configured" || echo "Reader missing"
        dir=${TELEMETRY_CERT_DIR:-/run/monitoring}
        for file in ca.pem cert.pem key.pem; do
            test -r "$dir/$file" && echo "$file readable" || echo "$file missing or unreadable"
        done
    '
done
```

For a dedicated host, provision persistent storage and mTLS using the instructions above. Bind the reader and collector to the private interface and restrict inbound TCP 18443 and 14318 to the application hosts. Install the API client identity on the booking host before configuring either deployment environment.

Verify reader access from the booking host for the approved private hostname before promotion:

```sh
sudo curl --fail --silent --show-error --max-time 5 --output /dev/null \
    --cacert /srv/cheapestgo-monitoring/keys/api/ca.pem \
    --cert /srv/cheapestgo-monitoring/keys/api/cert.pem \
    --key /srv/cheapestgo-monitoring/keys/api/key.pem \
    "https://${MONITOR_PRIVATE_DNS:?set the monitoring hostname}:18443/prometheus/api/v1/query?query=vector%281%29"
```

Set `TELEMETRY_ENDPOINT` and `MONITORING_QUERY_ORIGIN` in each GitHub deployment environment (`production` and `production-airanggo` for the production API). The deploy workflow injects them when it creates each API container. Verify one brand at a time using a normal health request and its recent timestamp in Staff Console. Historical requests from before export started have no central trace.

## Application instrumentation

The API receives sampled client events at `POST /api/v2/client-events`. Search Loki by `client_request_id` for the client report, then by `request_id` for its server request. The browser surfaces are `cheapestgo`, `airanggo` and `staff`. The mobile adapter uses `flutter`. The two Next servers read `TELEMETRY_ENDPOINT`, `TELEMETRY_CERT_DIR` and `DEPLOY_ENV` at runtime. Provisioning issues separate client identities in `cheapestgo-web`, `airanggo-web`, and `staff-web`. Mount only the matching directory read-only at `/run/monitoring`, give the process supplementary group 19091, and attach it to the private ingestion network. For an existing installation, issue these client-auth certificates using its existing monitoring CA.

To follow a checkout, filter `{service_name="cheapestgo-api"} | workflow_id="<uuid>"` in Grafana Explore. Search and selection come from the matched API route. Supplier attempt and result records share `attempt_id`. Signed Stripe callbacks recover the workflow from the payment digest stored at checkout. The payment and confirmation stages report their own outcomes. The supplier dashboard reports elapsed time since observed success and failure and shows unknown for missing evidence.

Apply the monitoring workflow and error-group migrations before enabling application telemetry. `monitoring_error_groups` contains one local row per fingerprint with its count and first and last observation. The API batches updates and expires old groups after 90 days. `error.group` records in Loki contain the fingerprint, category, operation, kind and cumulative count. The monitoring acceptance job sends a synthetic parser failure twice, queries the scrubbed result through Grafana and checks the count in PostgreSQL.

Sentry forwarding is deferred until operations approves a destination. No DSN is consumed by the grouping worker. Approval and confirmation of a scrubbed synthetic event at that destination precede forwarding production errors.
