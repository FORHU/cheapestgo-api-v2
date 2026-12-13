# Alerts and incidents

What raises an alert, where it goes, and what is recorded about it. Covers #214, #215 and #216.

## The shape of it

```
Prometheus  --rules-->  Alertmanager  --SMTP-->       ops@forhu.ai      (delivery)
                              |
                              +--webhook-->  POST /api/v2/internal/alerts  (record)
                                                      |
                                              monitoring_incidents
                                              monitoring_incident_transitions

GitHub Actions  --probe-->  cheapestgo.com / airanggo.com / staff sign-in   (#216)
```

Delivery and record are separate on purpose. The email leaves Alertmanager over SMTP and touches
neither the booking API nor its database, because an alert about the API must not depend on the
API being able to send it. The webhook is the durable record, and its endpoint answers `200` even
while the database is unreachable so that a struggling database is not also absorbing Alertmanager
retries.

The uptime probe exists because everything in the first diagram runs on the production box. When
that box dies, it dies too.

## What is actually running (2026-12-13)

**Prometheus, Alertmanager and the collector are not deployed.** The production box has 3,835 MiB
and no swap with the booking path on it (see [monitoring-host.md](./monitoring-host.md)), and the
rules below read metrics the API only emits when `TELEMETRY_ENDPOINT` is set, which in production
it is not. The diagram above is the design, not the state.

Two things do run:

```
GitHub Actions  --probe-->  cheapestgo.com / airanggo.com / staff sign-in   (#216)

cron sidecar  --*/5-->  GET /api/v2/cron/evaluate-alerts
                               |  reads the booking tables
                               +--SMTP-->  ops@forhu.ai           (delivery)
                               +-------->  monitoring_incidents   (record)
```

`src/lib/monitoring/evaluate.ts` evaluates six thresholds against Postgres in place of Prometheus.
It reads the tables the money paths write unconditionally — `supplier_booking_attempts`,
`hotel_bookings`, `hotel_booking_payments`, `email_logs` — so it needs no collector, no exporter
and no new host.

| Alert | Condition | Severity |
|---|---|---|
| `SupplierAttemptUnresolved` | an attempt opened >15m ago and never closed | critical |
| `HotelBookingsNeedReview`   | a booking held at NEEDS_REVIEW or SUPPLIER_BOOKING >30m | critical |
| `PaymentCaptureFailures`    | 2+ failed hotel payments in 30m | critical |
| `SupplierBookingFailures`   | 3+ failed supplier calls in 15m | warning |
| `HotelBookingFailures`      | 3+ bookings at FAILED or REFUND_FAILED in 30m | warning |
| `EmailDeliveryFailures`     | 5+ failed sends in 30m | warning |

The incidents it raises are fingerprinted `db:<environment>:<alertname>`, so they land in the same
`monitoring_incidents` table and the same admin views as Alertmanager's, and the acknowledge and
resolve endpoints work on them unchanged.

It emails on a transition only: the first firing, a re-fire after acknowledgement or resolution,
and the clear. A condition already firing is written — `last_seen` and `occurrences` are how you
tell a blip from the fourth time this week — and not sent.

**What it cannot do.** It runs inside the API, so it cannot tell you the API is down; that is the
off-host probe's job and the reason the probe is a workflow rather than a cron route. It sees
nothing of host CPU, memory, disk or dropped telemetry — those need Prometheus. Its thresholds are
constants in a compiled image, so changing one is a deploy, not the SIGHUP below. And a check whose
own query fails is reported in the response and leaves the incident alone, rather than counting
zero and resolving something that never cleared.

**When the stack lands, delete it** — the route, the module and its crontab line. Two evaluators
raising one condition under two fingerprints is two incidents and two emails for one fault.

## Changing a threshold

Thresholds live in the rule files, which are bind-mounted. Changing one is an edit and a reload,
not a deploy:

```sh
vi monitoring/rules/platform.yml
docker compose -f monitoring/compose.yml kill -s SIGHUP prometheus
```

Recipients and SMTP settings are the same, in `monitoring/config/alertmanager.yml`:

```sh
vi monitoring/config/alertmanager.yml
docker compose -f monitoring/compose.yml kill -s SIGHUP alertmanager
```

**If the Discord overlay is deployed, edit `alertmanager-discord.yml` as well.** Alertmanager has
no include mechanism and the overlay replaces the base file wholesale, so the email half exists
twice. `alertRouting.test.ts` fails if they drift — that test is the only thing standing between a
one-file edit and alerts that silently stop.

## What is configured where

| Setting | Where | Secret? |
|---|---|---|
| Alert thresholds | `monitoring/rules/platform.yml` | no |
| Recipients, SMTP host, grouping, inhibition | `monitoring/config/alertmanager.yml` | no |
| SMTP password | Docker secret, `OPS_SMTP_SECRET_FILE` | yes |
| Incident webhook credential | Docker secret, `OPS_CRON_SECRET_FILE` — the API's `CRON_SECRET` | yes |
| Database evaluator thresholds | `src/lib/monitoring/evaluate.ts` — a deploy, not a reload | no |
| Database evaluator recipient | `OPS_ALERT_EMAIL`, default `ops@forhu.ai` | no |
| Probe recipient | repo variable `UPTIME_ALERT_EMAIL` | no |
| Probe sender | repo variable `UPTIME_ALERT_FROM` | no |
| Probe SMTP host | repo variable `UPTIME_SMTP_HOST` (defaults to ap-southeast-1) | no |
| Probe SMTP credentials | repo secrets `UPTIME_SMTP_USER` / `UPTIME_SMTP_PASS` | yes |

Everything sends over **AWS SES SMTP** since #266; Resend is gone. The probe uses its own SES SMTP
credentials, separate from the API's, so revoking one does not silence the other.

They still share a provider, which is the same gap stated honestly: an SES outage silences the
probe as well as the mail it is watching. It is weaker than it sounds — what the probe reports is
the production host being unreachable, and SES does not run on that host — but closing it properly
means a second provider, which is a cost decision rather than a code one.

Note also that **`EMAIL_TRANSPORT` must be set explicitly** on every environment. Unset it falls
back to `smtp`; the old fallback was `resend`, and no container set the variable, which is how
production sent through Resend for months with nobody deciding to. `config.ts` warns at boot.

## The rules

| Alert | Fires on | Severity |
|---|---|---|
| `ApiNotReporting` | no telemetry for 3 minutes | critical |
| `ApiErrorRateHigh` | 5xx above 5% of requests over 5 minutes | critical |
| `PaymentFailures` | 3 payment failures in 10 minutes | critical |
| `BookingConfirmationFailures` | 2 confirmation failures in 10 minutes | critical |
| `SupplierFailures` | 5 failures from one provider in 10 minutes | warning |
| `DatabaseUnavailable` | the API cannot reach Postgres | critical |
| `HostCpuHigh` / `HostMemoryHigh` | 85% / 90% sustained 15 minutes | warning |
| `DiskSpaceLow` | 85% of any mount | critical |
| `ScheduledJobFailures` | 3 failed runs or retries in 30 minutes | warning |
| `WebhookDeliveriesRejected` | 5 rejected in 15 minutes | warning |
| `TelemetryDropped` | the collector is refusing or the buffer is full | warning |

A database outage inhibits everything it causes, and an API that is not reporting inhibits its own
error rate. Without those, one cause arrives as five emails and the one that matters is lost.

## Working an incident

Open incidents are at `GET /api/v2/admin/monitoring/incidents/history?open=true`, and in the staff
console. Acknowledging says a person has seen it; it does not clear the condition and does not stop
alerting. Resolving by hand is for a condition Alertmanager cannot observe clearing.

Both are recorded in `monitoring_incident_transitions` with who and when, and in
`admin_audit_log` through the one audit writer. The same condition firing again reuses its incident
row, increments `occurrences` and clears any stale acknowledgement — so the row answers "has this
happened before, and what did we do last time".

## Acceptance exercises (#217) — NOT YET RUN

These require a staging environment, isolated databases, and deliberately breaking things. None of
it has been executed; this is the script, not a result.

| Exercise | Evidence to capture |
|---|---|
| TravelgateX timeout | `SupplierFailures` fires; search still answers its contract |
| TravelgateX 200 with zero hotels | no alert; empty result handled |
| Mystifly booking failure | incident traced to its originating request id |
| Stripe success, confirmation failure | `BookingConfirmationFailures`; booking reaches `NEEDS_REVIEW` |
| SES delivery failure | email_logs row recorded `failed`, booking unaffected |
| Internal HTTP 500 | `ApiErrorRateHigh` after the threshold |
| Failed job and webhook redelivery | `ScheduledJobFailures`, `WebhookDeliveriesRejected` |
| Database outage | `DatabaseUnavailable`; symptoms inhibited; transitions buffered then drained |
| Monitoring outage | the uptime probe emails; Alertmanager does not |
| Admin refund | appears in `admin_audit_log` |
| Restricted staff access | denied at the API, not only hidden in the console |
| Injected sensitive markers | absent from Loki, Tempo, Prometheus and the alert emails |

Also required by #217 and not done: baseline and instrumented p95/p99 latency with the overhead
stated, resource use, queue drops and disk growth, and a rehearsed deployment and rollback.

## Rollback

The rules and the Alertmanager config are files: revert them and send `SIGHUP`. The migration is
additive and nothing reads the tables except the incident endpoints, so reverting the API without
reverting the migration is safe. `monitoring/discord.yml` is unchanged in behaviour apart from
keeping the `operator` network — removing that line disables the operations email and nothing else.
