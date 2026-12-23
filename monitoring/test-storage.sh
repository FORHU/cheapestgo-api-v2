#!/usr/bin/env bash
# Disposable files and mappings on the GitHub Actions runner.
set -euo pipefail
scratch=$(mktemp -d)
export MONITOR_DATA="$scratch/data" MONITOR_KEYS="$scratch/keys"
stores=(prometheus loki tempo grafana alertmanager)
mkdir -p "$MONITOR_DATA"
# Throwaway operations secrets. The compose file requires these variables so a production
# stack cannot start without a real SMTP password or webhook credential (#214); a runner
# only needs files that exist.
mkdir -p "$scratch/secrets"
printf 'runner-only' > "$scratch/secrets/smtp"
printf 'runner-only' > "$scratch/secrets/cron"
export OPS_SMTP_SECRET_FILE="$scratch/secrets/smtp" OPS_CRON_SECRET_FILE="$scratch/secrets/cron"
python3 monitoring/provision.py "$MONITOR_KEYS"
if python3 monitoring/persistent.py config >/dev/null 2>&1; then exit 1; fi
for name in "${stores[@]}"; do
  mkdir "$MONITOR_DATA/$name"
  image="$scratch/$name.img"
  truncate -s 160M "$image"
  head -c 64 /dev/urandom > "$scratch/$name.key"
  cryptsetup luksFormat --batch-mode --pbkdf pbkdf2 --key-file "$scratch/$name.key" "$image"
  mapping="cg-${scratch##*.}-$name"
  cryptsetup open --key-file "$scratch/$name.key" "$image" "$mapping"
  mkfs.ext4 -q "/dev/mapper/$mapping"
  mount "/dev/mapper/$mapping" "$MONITOR_DATA/$name"
  mkdir "$MONITOR_DATA/$name/data"
done
chown 65534:65534 "$MONITOR_DATA"/{prometheus,alertmanager}/data
chown 10001:10001 "$MONITOR_DATA"/{tempo,loki}/data
chown 472:0 "$MONITOR_DATA/grafana/data"
python3 monitoring/persistent.py up -d
health() {
  curl --fail --silent --show-error --retry 30 --retry-all-errors --retry-delay 2 --max-time 5 \
       --cacert "$MONITOR_KEYS/grafana/ca.pem" https://localhost:13000/api/health
}
health
for name in "${stores[@]}"; do
  test -n "$(find "$MONITOR_DATA/$name/data" -mindepth 1 -maxdepth 1 ! -name lost+found -print -quit)" || test "$name" = alertmanager
done
python3 monitoring/persistent.py down
sha256sum "$MONITOR_DATA/grafana/data/grafana.db" > "$scratch/digest"
for name in "${stores[@]}"; do
  mapping="cg-${scratch##*.}-$name"
  umount "$MONITOR_DATA/$name"
  cryptsetup close "$mapping"
  cryptsetup open --key-file "$scratch/$name.key" "$scratch/$name.img" "$mapping"
  mount "/dev/mapper/$mapping" "$MONITOR_DATA/$name"
done
sha256sum -c "$scratch/digest"
python3 monitoring/persistent.py up -d
health
python3 monitoring/persistent.py down
