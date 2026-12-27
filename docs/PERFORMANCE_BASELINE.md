# Performance baseline

Measured on commit `c3c9d17`, before any source change. Windows 11, Node 24.14.1.

> The tables below are the first pass's single runs, and the "under about 20%" noise estimate was too
> low: medians differ by up to about 2× between runs. For five-run comparisons use
> [OPTIMIZATION_REPORT.md](OPTIMIZATION_REPORT.md).

`npm run benchmark` (`--runs 5 --json out.json`) is offline. Each run is a fresh process. It reports
pooled p50, p95 (20+ samples), p99 (100+), the range of per-run medians, and CPU time over wall time.
To measure an older commit, copy `scripts/benchmark.js` into a checkout of it.

## Method

`scripts/benchmark.js` builds a seeded universe of 218 stocks with a full 375-bar session of
1-minute candles, then times the service's own code paths and local HTTP requests. Values are
milliseconds, from one run per version on a developer laptop, so treat differences under about 20% as noise.

## Baseline results

| Measurement | p50 | p95 |
| :--- | ---: | ---: |
| Live tick batch: re-score 218 stocks | 61.8 | 91.7 |
| Order-block detection, 218 stocks | 258.8 | 296.6 |
| Re-score with fresh order blocks (poll) | 368.5 | 408.5 |
| Funnel snapshot | 95.6 | 116.8 |
| Update 200 tracked alert outcomes | 37.7 | 56.0 |
| SQLite alert insert + cooldown lookup + flow snapshot | 0.57 | 1.06 |
| Serialize public state (773 KB) | 8.2 | 10.5 |
| Broadcast with no page open | 8.1 | 11.7 |
| `GET /api/state` (79 KB gzipped) | 35.8 | 45.3 |
| `GET /api/ob/live/snapshot` | 117.4 | 142.1 |
| `GET /static/ob/orderblock.js` (153 KB gzipped) | 30.6 | 39.8 |

| Other | Value |
| :--- | :--- |
| Service construction | 31 ms |
| First demo poll (10 stocks) | 72 ms |
| RSS / heap after the run | 496 MB / 121 MB (the benchmark's own load, not an idle server) |
| Tests | 114: 113 pass, 1 fail (path separators on Windows), 15.5 s |
| `npm run build` | succeeds, 6 static pages, about 17 s wall clock |
| `npm ci` | 112 packages, 1 high-severity advisory (`ws`) |
| Require cycles | none |

CPU profile of the benchmark (share of samples): `formatISTTime` 30%, `LivePathTracker.candles` 13%,
`istDate` in `intraday-path.js` 10%, order-block detection 6%, garbage collection 5%.

## Not measured

Live tick throughput and data freshness with a real feed, live reconnect behaviour, CPU utilization of
a running server, browser load time, frame rate and re-render cost, database contention, and
`npm run dry-run` against live data (it contacts Tredye; `--demo --dry-run` was run instead).
