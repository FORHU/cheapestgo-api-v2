# Where the monitoring stack runs

**December 14 decision.** The team retained the central collection stack for isolated testing. Production uses the database evaluator and the off-host uptime probe. The capacity measurements and alternatives below record the earlier assessment. [Alert operations](./alerts-and-incidents.md) · [Decision in #217](https://github.com/FORHU/cheapestgo-api-v2/issues/217)

A decision record for the observability work, and the measurement behind it.
The short version: **the production box cannot host the full stack, and the
honest peak number has not been measured yet.**

## The box

`i-06fded66990e6333b`, t3.medium — 2 vCPU, 3,835 MiB usable, **no swap**. The
50 GB root volume has 26 GB free. No swap is the constraint that matters: there
is no cushion, so an over-commit is an OOM kill, and the booking path is on the
same box.

## Measured, 2026-12-10 03:53 UTC

```
             total   used   free   available
Mem:          3835   1969    231        1582
Swap:            0      0      0
```

Per container:

| Container | RSS | Note |
|---|---|---|
| `airanggo-v2-app` | 586.6 MiB | |
| `cheapestgo-v2-app` | 249.6 MiB | |
| `airanggo-v2-staff` | 180.2 MiB | **orphan** — nothing in nginx points at 4045 |
| `cheapestgo-v2-staff` | 178.8 MiB | **orphan** — nothing points at 4043; `staff.cheapestgo.com` → 4046 |
| `cheapestgo-staff` | 72.4 MiB | the live staff console |
| `cheapestgo-v2-api` | 79.1 MiB | |
| `airanggo-v2-api` | 76.6 MiB | |
| `cheapestgo-redis` | 6.9 MiB | |
| `cheapestgo-v2-cron` | 5.6 MiB | |

### Caveats on that number, stated plainly

- **It is not a peak sample.** 03:53 UTC is 11:53 in Singapore — mid-morning, not
  the evening booking peak.
- **It is one sample, not a distribution.** A single `free -m` says nothing about
  variance, and the Next.js apps expand into whatever is free: the 440 MiB
  previously recorded for this box was measured when they had done exactly that.
- **It was taken minutes before the 04:00 portfolio sync**, which is the heaviest
  scheduled job on the box — it pages roughly 25,000 hotels a minute for about
  50 minutes against a 1.28M-row table. Any capacity decision has to survive that
  window, and this sample does not describe it.

## Reclaimable first

The two orphaned staff containers are **359 MiB** of pure waste. Nothing routes
to 4043 or 4045; `staff.cheapestgo.com` has pointed at 4046 since the 2026-12-07
cutover, and the `.bak` nginx config from that date confirms 4043 was the old
target.

They will not go away on their own. api-v2#197 removed the staff container from
app-v2's deploy, which also removed the `docker rm -f` that used to clean them up
on each deploy. They now need one manual removal.

Do that before measuring anything, or the measurement describes a state nobody
intends to keep.

## The ask

A six-component stack — Collector, Prometheus, Loki, Tempo, Grafana,
Alertmanager — needs roughly 1–1.5 GiB.

## Options

| Option | Verdict |
|---|---|
| Same box, full stack | **No.** 1,582 MiB available plus 359 MiB reclaimed is ~1.9 GiB, which "fits" 1.5 GiB only on paper. With no swap, during the portfolio sync, sharing 2 vCPU with the booking path, and with Prometheus and Loki both wanting disk, the first bad hour kills a container. The one that dies need not be Grafana. |
| Same box, drop Tempo | Possible, and the cheapest path to something. Costs searchable traces. Still shares 2 vCPU and a disk with checkout. |
| Separate host | **Recommended.** A small dedicated instance isolates the stack from the booking path, which is the actual requirement — monitoring that can starve what it monitors is worse than none. It also survives resizing or replacing the app box. |
| Resize the app box | Defers the isolation problem rather than solving it, and raises the bill on the instance that must never go down. |

**Recommendation: a separate host.** Whatever is chosen, the stack gets hard CPU,
memory and disk limits, so it cannot starve checkout.

## Before this is decided for real

One sample is not a basis for sizing. Reclaim the 359 MiB, then record
`free -m` and `docker stats` every five minutes for 24 hours — including an
04:00 portfolio window and an evening peak — and size against the worst
observation, not the mean.

Until that exists, this document records a recommendation, not a measurement.
