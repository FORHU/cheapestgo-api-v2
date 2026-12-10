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
