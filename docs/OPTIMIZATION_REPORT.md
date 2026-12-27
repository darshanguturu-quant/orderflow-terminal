# Optimization report

Branch `feature/engineering-optimization`, compared with `c3c9d17`. Two passes. Nothing here was
measured against a live broker or a live market.

## Status at a glance

| Item | Implemented | Verified how | Still outstanding |
| :--- | :--- | :--- | :--- |
| 2027 holiday calendar, overrides | yes | unit tests | compare with the circular PDF; Muhurat sessions |
| Upstox request timeout | yes, **off by default** | local stalling server | choose a value; try it against Upstox |
| Live-feed lifecycle | yes | local mock WebSocket server | a real session: stalls, drops, heartbeat |
| Smaller event stream | yes | tests; headless browser on demo data | patch sizes on real data |
| Backtest baseline and validation split | yes | synthetic data only | **run it on real candles** |
| Benchmark | yes | 5 runs on old and new code | live network and browser performance |
| CPU and SQLite optimizations (first pass) | yes | golden digests, benchmark | tick-batch timing on a real feed |

## Performance: old against new, five runs each

Median milliseconds, with the lowest and highest single-run median. Synthetic 218-stock session,
i7-12650H laptop, Node 24.14.1, Windows 11.

| Path | `c3c9d17` | now |
| :--- | ---: | ---: |
| Order-block detection, 218 stocks | 288.8 (247–381) | 25.9 (11–34) |
| Re-score with fresh order blocks | 382.6 (347–425) | 59.9 (24–66) |
| Funnel snapshot | 99.4 (93–108) | 10.4 (4–15) |
| Live tick batch | 63.2 (59–71) | 21.8 (10–26) |
| `GET /api/ob/live/snapshot` | 118.7 (109–134) | 37.5 (17–50) |
| Update 200 alert outcomes | 40.4 (33–538) | 7.7 (3–11) |
| Broadcast with no page open | 9.5 (9–11) | 0.53 (0.2–0.8) |

Run ranges overlap, so **no difference is claimed**, for: service start, first demo poll, state
serialization, `GET /api/state`, the static bundle, fonts, SQLite inserts and memory.

**Correction to the first pass:** it reported the first demo poll improving from 71.8 to 30.7 ms. That
came from one run per version and does not reproduce (37.4 → 37.1 ms).

All rows above are computation (CPU time about equal to wall time), including the HTTP ones over
loopback. SQLite inserts wait on disk (CPU/wall 0.79). Network and broker latency are not measured.

## Event stream (second pass)

| What a dashboard receives per update | Bytes |
| :--- | ---: |
| Full `state` event (default, unchanged) | 773,495 |
| `?view=status`, used by the bundled page | 210 |
| `?v=2` patch, 20 stocks moved | 1,757 |
| `?v=2` patch, 218 stocks moved | 15,865 |

Diffing plus serializing a patch takes about as long as serializing the full state (about 9 ms), so
this saves bandwidth and client parsing, not server CPU. See [EVENT_STREAM.md](EVENT_STREAM.md).

## Reliability (second pass)

| Problem | Change |
| :--- | :--- |
| A stalled feed-authorize request left the attempt pending and blocked every reconnect | always bounded (15 s) |
| A connection that died without a close frame looked open (the watchdog runs only in market hours) | ping every 30 s, dropped after a silent interval |
| A feed that opened and dropped at once was retried every few seconds indefinitely | delay resets only after 60 s of uptime |
| An attempt overtaken by a new token could schedule an extra reconnect | ignored |
| A replaced socket overwrote `lastError` | ignored |
| A failing tick handler was silently swallowed with decode errors | logged; bad frames counted (`wsBadFrames`) |
| REST requests had no configurable limit | `UPSTOX_REQUEST_TIMEOUT_MS`; a token exchange is never retried |

Handshake timeout (15 s) and backoff on refusals already existed and keep their values.

## Backtest (second pass)

- The runner's "baseline" now uses the 0.5 × ATR stop that live plans use; it had used 0.25 × zone.
- **In-sample data is now labelled.** The live thresholds were chosen on 31 August – 27 November 2026.
  Sessions after that are reported separately, with standard errors clustered by session, and are
  called "insufficient data" below 40 sessions or 200 trades.
- Trades that open beyond the stop are now counted and reported. They are still left out, which flatters
  results by at least their costs.
- Look-ahead audit: on 12 synthetic sessions, the trades up to every bar are identical with and without
  the later bars. No leak was found in entry features.
- **No out-of-sample result exists yet.** There is no candle cache or credential here. About a month of
  sessions after the design period exists, short of the 40 needed.
- The existing [backtest](ORDER_BLOCK_BACKTEST.md) finds order-block retests net negative after costs.
  Nothing here shows otherwise, and no threshold was changed.

To get the real numbers, with a connected token:
`node --env-file-if-exists=.env scripts/backtest-ob.js --days 130`.

Remaining sources of optimism: today's F&O list (survivorship), six rules picked from one window,
assumed fills, one flat cost figure, bar-index time of day, and `/app/edge` weekly verdicts that
include design weeks.

## First-pass changes

| Change | Why |
| :--- | :--- |
| One cached `Intl.DateTimeFormat`; format times only for the blocks kept | 30% of profile samples |
| Cache candle arrays until the tape changes; aggregate in one ordered pass | 13% of samples, plus most garbage in the tick path |
| Memoize the session day per minute; integer arithmetic for IST day and minute | called for every candle of every stock |
| Cache prepared statements; update outcomes in one transaction | one commit instead of one per row |
| Skip building and serializing state when no page is connected | work nobody received |

Golden digests of candle aggregation, order blocks, paths, scoring, ranking and time formatting are
identical to `c3c9d17` after both passes.

## Behaviour changes

1. A live broker-priced first poll waits for `confirmPolls`, so `NEW_STRONG_FLOW` no longer fires on it.
2. Zerodha alert outcomes are filled in.
3. Cross-site POSTs get 403.
4. `<`, `>`, `"` and backtick are removed from Tredye text.
5. The dashboard receives Barlow Condensed, which its CSS asks for.
6. The listed 2027 holidays close the market: no polling or alerts.
7. The bundled page subscribes to the status view.
8. The live feed is pinged, and its authorize request times out after 15 s.
9. The backtest runner's baseline tables use the ATR stop, so they differ from the published report.

## Outstanding, in order

1. Run the validation on real candles once 40 sessions after 27 November exist (about late January 2027).
2. Watch one live session with the new feed handling.
3. Decide whether to set `UPSTOX_REQUEST_TIMEOUT_MS` by default.
4. Verify the 2027 dates against the circular.
5. Refresh order-block status on tick batches, and measure the effect.
6. Reduce the snapshot re-fetch, now the dashboard's largest transfer.
7. Timeouts for Zerodha CSV, OAuth and SSE-POST requests.
