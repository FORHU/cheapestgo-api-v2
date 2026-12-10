#!/bin/sh
# Put the cron credential in a file, not on thirty command lines a minute.
#
# Every job here used to carry `-H "Authorization: Bearer $CRON_SECRET"`, which supercronic's
# shell expanded before exec — so the secret sat in the argv of each curl process, readable by
# `ps` from inside the container and from the host, and present in any paste of that output.
# That is how it was disclosed on 2026-12-09. `curl -H @file` (7.55+) reads the header from a
# mode-600 file instead, which does not show up in a process listing.
#
# This is a reduction, not a seal: the value is still in the container's environment, so root
# on the host can read /proc/<pid>/environ. The exposure it closes is the accidental one.
set -eu

: "${CRON_SECRET:?CRON_SECRET is not set — every job would 401}"

umask 077
printf 'Authorization: Bearer %s\nX-Job-Source: supercronic\n' "$CRON_SECRET" > /run/cron-auth

case "${CRON_SCHEDULE:-full}" in
    full) exec supercronic /app/crontab ;;
    discord-only) exec supercronic /app/discord.crontab ;;
    *) echo "Unknown CRON_SCHEDULE" >&2; exit 1 ;;
esac
