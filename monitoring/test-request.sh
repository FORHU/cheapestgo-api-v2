#!/usr/bin/env bash
# Isolated GitHub runner. Use the same image and route as the deployed API.
set -euo pipefail
scratch=$(mktemp -d)
export MONITOR_KEYS="$scratch/keys" TRACE_SAMPLE_PERCENT=100 API_BASE_URL=http://localhost:14000
python3 monitoring/provision.py "$MONITOR_KEYS"
compose=(docker compose -f monitoring/compose.yml)
app=(docker compose -f monitoring/test-app.yml)
trap '"${app[@]}" down; "${compose[@]}" down' EXIT
"${compose[@]}" up -d
"${app[@]}" up -d
curl -fsS --retry 35 --retry-delay 2 --retry-all-errors --cacert "$MONITOR_KEYS/grafana/ca.pem" https://localhost:13000/api/health
curl -fsS --retry 20 --retry-all-errors --retry-delay 1 "$API_BASE_URL/api/v2/health"
sleep 2
python3 monitoring/verify-request.py
