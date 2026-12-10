# API monitoring

Only records projected by `src/lib/observability/events.ts` are eligible for central collection. Static event names and bounded numbers are the schema. The exporter must never attach Express requests, logger messages, exceptions, stdout, Docker logs or database audit rows. Add a projection and marker regression before adding a field. Privileged actions stay in `admin_audit_log` under its existing access and retention policy.

## Start an isolated acceptance stack

On Linux with Docker Compose v2, Python 3 and OpenSSL, create credentials in a **new** absolute directory on a restricted volume. Use a root shell for provisioning. Add only the API service account to supplementary GID 19091 when mounting its own `api` directory. Each service receives its own private key. Keep the CA private key offline after issuance. Certificates expire after 90 days. Provision a fresh directory and roll all participants to rotate the trust root.

```sh
export MONITOR_KEYS=/srv/cheapestgo-monitoring/keys
python3 monitoring/provision.py "$MONITOR_KEYS"
docker compose -f monitoring/compose.yml up -d
docker compose -f monitoring/compose.yml ps
docker compose -f monitoring/compose.yml down
```

`GRAFANA_PORT` (13000) and `OTLP_PORT` (14318) publish only on host IPv4 loopback. Use SSH forwarding for remote operator access. Trust `grafana/ca.pem` locally and sign in as `admin` using `grafana/admin-password`. The OS enforces service CPU, memory, PID and write limits in Compose. Writable stores in this acceptance profile use size-limited tmpfs and disappear at stop. Docker diagnostic logs rotate at two 2 MiB files per service. The collector is stateless. Its HTTPS listener verifies a client certificate. The API container may join only `cheapestgo-monitoring_ingest` and send to `https://collector:4318` with its dedicated client certificate. Operator traffic, OTLP and all cross-container connections use TLS. Grafana queries require its password. The private backend network is separate from the booking network. No application service is part of this project.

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

Set `TELEMETRY_ENDPOINT=https://collector:4318` and `TELEMETRY_CERT_DIR=/run/monitoring` for the API process. Mount only its `api` credential directory there, join the private ingest network, then restart the API. Leaving the endpoint unset disables export. The booking path never waits for telemetry delivery. Per-process buffers cap at 256 log records and 256 spans. Export failures and buffer drops are counted by signal in `cheapestgo_telemetry_dropped_total` once connectivity returns.

On an existing installation run `python3 monitoring/datasources.py "$MONITOR_KEYS"` before recreating Grafana. Fresh provisioning already renders the three authenticated datasource definitions. In Grafana open **CheapestGo API health**, paste the response's `X-Request-ID` in the Request ID field, expand the log, and follow TraceID. Prometheus stores trace links in exemplars, keeping IDs out of time-series labels. The metric carries one exemplar per flush and steady-state traces follow the sampler.

For an acceptance run, set `TRACE_SAMPLE_PERCENT=100`, recreate the collector, and send a single request through the target API. `MONITOR_KEYS` points to the local monitoring credentials. `GRAFANA_URL` defaults to `https://localhost:13000`, reachable through an SSH tunnel. `API_BASE_URL` is the origin without `/api/v2`. Run `python3 monitoring/verify-request.py` during a quiet interval and keep the printed IDs as evidence. Restore the normal sampling percentage after the test.
