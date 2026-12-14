#!/usr/bin/env bash
# Isolated GitHub runner. Use the same image and route as the deployed API.
set -euo pipefail
scratch=$(mktemp -d)
export MONITOR_KEYS="$scratch/keys" TRACE_SAMPLE_PERCENT=100 API_BASE_URL=http://localhost:14000
# Throwaway operations secrets. The compose file requires these variables so a production
# stack cannot start without a real SMTP password or webhook credential (#214); a runner
# only needs files that exist.
mkdir -p "$scratch/secrets"
printf 'runner-only' > "$scratch/secrets/smtp"
printf 'runner-only' > "$scratch/secrets/cron"
export OPS_SMTP_SECRET_FILE="$scratch/secrets/smtp" OPS_CRON_SECRET_FILE="$scratch/secrets/cron"
python3 monitoring/provision.py "$MONITOR_KEYS"
compose=(docker compose -f monitoring/compose.yml)
app=(docker compose -f monitoring/test-app.yml)
trap '"${app[@]}" down; "${compose[@]}" down' EXIT
"${compose[@]}" up -d
"${app[@]}" up -d
curl -fsS --retry 35 --retry-delay 2 --retry-all-errors --cacert "$MONITOR_KEYS/grafana/ca.pem" https://localhost:13000/api/health
curl -fsS --retry 20 --retry-all-errors --retry-delay 1 "$API_BASE_URL/api/v2/health"
sleep 2
for migration in db/migrations/{20261210000001_monitoring_payment_workflows,20261210000002_monitoring_error_groups,20261213000001_monitoring_incidents,20261214000002_monitoring_source_brand}.sql; do
    sed '/^-- migrate:down/,$d' "$migration" | "${app[@]}" exec -T db psql -q -U postgres -v ON_ERROR_STOP=1
done
python3 monitoring/verify-request.py
"${app[@]}" exec -T db psql -At -U postgres -c "SELECT count(*), SUM(occurrences) FROM monitoring_error_groups WHERE source_brand='AirangGo' AND category='backend' AND operation='/api/v2/hotels/search'" | grep -qx '1|2'
# Run real SQL, capture the outage in Prometheus and keep liveness available.
export PGHOST=127.0.0.1 PGPORT=15432 PGUSER=postgres PGDATABASE=postgres PGPASSWORD=local-only PGCONNECT_TIMEOUT=2
export TEST_DB_CONTAINER=cg-monitor-acceptance-db-1
export MONITOR_CONTAINERS="cg-monitor-acceptance-api-1,$TEST_DB_CONTAINER" MONITOR_HOST_ID=acceptance MONITOR_CLIENT_DIR="$MONITOR_KEYS/observer"
curl -fsS "$API_BASE_URL/api/v2/health/ready"
python3 monitoring/infrastructure.py
python3 monitoring/verify-infrastructure.py 1

# Exercise the Staff Console contract against the same TLS services with isolated test accounts.
"${app[@]}" exec -T db psql -Xq -v ON_ERROR_STOP=1 -U postgres < db/baseline.sql
for migration in db/migrations/{20261127000004_role_permissions,20261127000005_audit_log_fields,20261203000001_staff_mfa_sessions,20261203000002_support_manager,20261204000001_support_escalations,20261210000003_monitoring_access}.sql; do
    sed '/^-- migrate:down/,$d' "$migration" | "${app[@]}" exec -T db psql -Xq -v ON_ERROR_STOP=1 -U postgres
done
python3 monitoring/verify-console.py

"${app[@]}" stop db
sleep 6
test "$(curl -s -o /dev/null -w '%{http_code}' "$API_BASE_URL/api/v2/health/ready")" = 503
curl -fsS "$API_BASE_URL/api/v2/health"
python3 monitoring/infrastructure.py
python3 monitoring/verify-infrastructure.py 0
"${app[@]}" start db
curl -fsS --retry 15 --retry-all-errors --retry-delay 1 "$API_BASE_URL/api/v2/health/ready"
python3 monitoring/infrastructure.py
python3 monitoring/verify-infrastructure.py 1
