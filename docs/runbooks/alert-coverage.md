# Alert coverage limits

| Question | Evidence available today | What would close the gap |
|---|---|---|
| Is the host running out of CPU or memory? | The standalone console samples the API process. A process sample cannot establish host-wide headroom. | Collect host CPU, available memory and swap. Keep samples off-host and assign sustained thresholds to an operator. |
| Is a disk filling up? | The six checks read application tables. They have no filesystem usage series. | Collect free bytes and percentage used per mount, retain history and send a low-space alert independently of the app. |
| Did telemetry go missing? | A standalone API retains up to 1,000 recent events in memory. The separate incident queue holds 500 entries and is lost on restart. | Export drop counts and heartbeat times to an independent receiver and alert on dropped events and stale heartbeats. |
| Did a specific email arrive? | A successful SMTP result establishes acceptance by the next server. Aggregate SES delivery, bounce and complaint counts describe a time window. | Attach an SES configuration set and event destination. Correlate provider message IDs and retain per-message delivery and bounce events. |
| How long can an outage go undetected? | The GitHub schedule requests a five-minute interval. The Dec 14–15, 2026 run history includes a gap longer than 20 hours. The probe checks HTTP availability. | Monitor the age of the last completed run independently if a detection deadline is required. Probe database readiness separately if it is part of the service objective. |

The Compose collector, Prometheus, Alertmanager, Loki, Tempo and Grafana files under `monitoring/` are retained for isolated testing and reference. They are outside the deployed alert path. The production host has 3,835 MiB of usable memory and no swap, and it serves bookings. The standalone console and Discord booking and chat notifications have separate configuration. [Host measurements](./monitoring-host.md) · [Incident operations](./alerts-and-incidents.md) · [Discord runbook](./discord-incidents.md)
