#!/usr/bin/env bash
# Isolated GitHub runner. Start the built API with test-only dependencies.
set -euo pipefail
scratch=$(mktemp -d)
export MONITOR_KEYS="$scratch/keys" TRACE_SAMPLE_PERCENT=100
python3 monitoring/provision.py "$MONITOR_KEYS"
compose=(docker compose -f monitoring/compose.yml)
"${compose[@]}" up -d
docker run -d --name cg-monitor-test-db -p 127.0.0.1:15432:5432 -e POSTGRES_PASSWORD=local-only postgres:17-alpine
export DATABASE_URL=postgresql://postgres:local-only@127.0.0.1:15432/postgres
export JWT_SECRET=ci-stub-not-a-secret JWT_REFRESH_SECRET=ci-stub-not-a-secret COOKIE_SECRET=ci-stub-not-a-secret STRIPE_SECRET_KEY=sk_test_stub
export TELEMETRY_ENDPOINT=https://localhost:14318 TELEMETRY_CERT_DIR="$MONITOR_KEYS/api" PORT=14000
export API_BASE_URL=http://localhost:14000
node dist/server.js >"$scratch/api.log" 2>&1 &
api_pid=$!
trap 'kill "$api_pid" || true; "${compose[@]}" down; docker rm -f cg-monitor-test-db' EXIT
curl -fsS --retry 35 --retry-delay 2 --retry-all-errors --cacert "$MONITOR_KEYS/grafana/ca.pem" https://localhost:13000/api/health
curl -fsS --retry 20 --retry-all-errors --retry-delay 1 "$API_BASE_URL/api/v2/health"
sleep 2
python3 monitoring/verify-request.py
