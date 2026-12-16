# Alerts and incidents

## Where alerts come from

The full cron sidecar calls `GET /api/v2/cron/evaluate-alerts` every five minutes with its bearer credential. The API reads Postgres, writes incident history, and submits transition emails to SES over SMTP. The deployment workflow selects the full scheduler with `START_CRON=true`. A Discord-only scheduler runs a different crontab. On dev, check which sidecar is running and invoke the evaluator manually for a drill if needed.

| Alert | Condition | Severity |
|---|---|---|
| SupplierAttemptUnresolved | An open supplier attempt between 15 minutes and 24 hours old | Critical |
| HotelBookingsNeedReview | A hotel booking created over 30 minutes ago, still in NEEDS_REVIEW or SUPPLIER_BOOKING | Critical |
| PaymentCaptureFailures | At least two failed hotel payment rows updated in 30 minutes | Critical |
| SupplierBookingFailures | At least three supplier attempts completed as failed in 15 minutes | Warning |
| HotelBookingFailures | At least three FAILED or REFUND_FAILED hotel bookings updated in 30 minutes | Warning |
| EmailDeliveryFailures | At least five failed email log entries created in 30 minutes | Warning |

A fingerprint identifies a rule within one deployment environment. The first firing, a recurrence after acknowledgement or resolution, and clearing can each send an email. Repeat firings advance `occurrences` and `last_seen`. A failed count appears in `errored` and preserves that incident. Inspect the response body even when the evaluator returns HTTP 200.

The independent AWS probe runs outside the application hosts. EventBridge invokes it every minute. It checks the public API health URL for each storefront and the staff sign-in page in parallel. Each completed observation publishes 1 when every endpoint returns HTTP 200 and 0 otherwise. CloudWatch raises an alarm after three failed or missing one-minute samples in four periods. Alarm history records changes, and SES sends a down email and a recovery email. The alarm includes a stopped timer, an invocation failure and a missing metric in the same detection window. [Deployment and verification](#deploying-the-independent-uptime-monitor)

The GitHub Actions **Uptime probe** also checks the public URLs. Two failed attempts open an issue. A healthy run closes it. GitHub owns production email until the independent monitor is armed and the repository variable `UPTIME_EMAIL_OWNER` is set to `aws`. After cutover, GitHub continues to maintain issues. Manual staging drills still send their labeled emails. GitHub schedules are best effort. The issue can appear later than the CloudWatch alarm. [Probe workflow](../../.github/workflows/uptime-probe.yml) · [Run history](https://github.com/FORHU/cheapestgo-api-v2/actions/workflows/uptime-probe.yml)

## Working an incident

1. Open incident history in the staff console, or request `GET /api/v2/admin/monitoring/incidents/history?open=true` with an authorized staff session. Use **All brands** for environment-wide evaluator incidents.
2. To acknowledge or resolve an incident, post an optional `note` to `/api/v2/admin/monitoring/incidents/<id>/acknowledge` or `/resolve`. Both require `monitoring.incidents.manage` and record the actor in the audit log.
3. For a held payment, reconcile the recorded booking and payment with the supplier and processor before taking action. Once the condition clears, check the resolution transition and the evaluator's `notified` count.
4. If the API is unreachable, check the environment's availability alarm and probe logs, then the GitHub issue. If email is missing, check which monitor owns delivery. Review the delivery Lambda logs for the SES submission or the GitHub workflow log for the SMTP result and recipient.

The internal webhook also accepts authenticated deliveries at `POST /api/v2/internal/alerts`. HTTP 200 reports separate `written` and `buffered` counts. During a database outage, each API process holds up to 500 pending notifications. It retries on new input and after 30 seconds following a failed drain, preserving arrival order. Overflow discards the oldest waiting entry. Restarting the API loses its in-memory queue. Verify the recovered transitions in Postgres before restarting a process that reported buffering.

## Configuration

| Component | Settings |
|---|---|
| Evaluator | `CRON_SECRET` authenticates the scheduler. `OPS_ALERT_EMAIL` defaults to `ops@forhu.ai`. `EMAIL_TRANSPORT=smtp`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` and `SMTP_PASS` configure delivery. |
| Uptime probe | Repository variables `UPTIME_ALERT_EMAIL`, `UPTIME_ALERT_FROM`, `UPTIME_SMTP_HOST` and separate secrets `UPTIME_SMTP_USER`, `UPTIME_SMTP_PASS` configure SES. Both senders depend on SES. |
| History | `monitoring_incidents` and `monitoring_incident_transitions` live in the API database and follow its backup and restore procedures. |

## Deploying the independent uptime monitor

From the repository root, use the infrastructure AWS profile and an authenticated `gh` session. The script packages the Lambda code in the deployment artifact bucket, provisions a separate CloudFormation stack per environment, waits for healthy observations and enables transition emails. The probe can publish only into the uptime metric namespace. The delivery function uses its execution role and can email only the configured sender/recipient combination. No SMTP password is copied to AWS.

```bash
bash monitoring/deploy-uptime.sh staging
# After the workflow has reached the default branch
bash monitoring/deploy-uptime.sh production
```

In ap-southeast-1 check `cheapestgo-uptime-<environment>-availability` in CloudWatch, the `CheapestGo/Uptime` metric for that environment and the probe's Lambda logs for per-URL status codes. Staging can use the SES mailbox simulator by setting `UPTIME_ALERT_EMAIL=success@simulator.amazonses.com` for a drill. Pause only the staging stack's EventBridge rule to exercise missing observations. Restore it and verify a single recovery transition. During a real incident, alarm timestamps give the observation time, while the SES receipt confirms submission.

To hand production email back to GitHub, set `UPTIME_EMAIL_OWNER=github` in repository variables, then redeploy the production stack with `SendAlerts=false`. Keep the sampler running to preserve alarm history. The production cutover and rollback affect monitoring independently of the booking API release.

## Changing and rolling back a threshold

1. Edit the count, window, threshold and operator-facing description together in `src/lib/monitoring/evaluate.ts`. Keep the alert name stable to preserve history.
2. Run the evaluator and incident regression tests. Exercise values on both sides of the threshold on dev. Check incident state, transition count and the captured test emails.
3. Deploy the reviewed API revision. Each running image contains compiled JavaScript. Reloading a Prometheus rule file has no effect on these six checks.
4. To roll back, revert the threshold change and deploy the revert through the same release path. For a dev rehearsal, the deployment workflow also accepts a known-good compatible SHA. Retain the incident tables. Run the evaluator against the same condition and verify that the previous threshold governs the result. Confirm booking replay, payment replay and search after the switch. [Deployment workflow](../../.github/workflows/deploy-dev.yml)

## Repeating the staging exercises

Use a disposable API, database and SMTP capture on the dev host for database stops, missing-table drills and marker scans. Seed synthetic records, use supplier and payment test fixtures, and keep the services on an internal network. Record the incident before removing a check's table. During a database outage record both webhook counts, the recovered transition order and the number of business records after duplicate calls. Check full test emails, incident rows and service logs for both canaries before cleanup. Test restricted API access with an authenticated monitoring reader and a permitted endpoint as a control.

To rehearse uptime from GitHub, dispatch the workflow with `exercise=disconnect` twice, then `exercise=recover` twice. Wait for each run to finish. The drill redirects the staging connection to a closed port on the runner, then uses the real dev health URL for recovery. It uses a dedicated issue and sends labeled drill emails to the configured recipient. Expect one opening, one closure and two successful SMTP submissions across the four runs.

[Acceptance evidence](https://github.com/FORHU/cheapestgo-api-v2/issues/217) · [Coverage limits](./alert-coverage.md)
