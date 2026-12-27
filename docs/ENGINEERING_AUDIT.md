# Engineering audit

Audit of commit `c3c9d17` (`main`). Architecture, module map, data flow, external APIs and database
access patterns are in [ARCHITECTURE.md](ARCHITECTURE.md). Security findings are in
[SECURITY_AUDIT.md](SECURITY_AUDIT.md).

## Overall

The code base is in better shape than most: pure engine modules, a causal backtest, a single guarded
WebSocket connection with bounded backoff and a silent-feed watchdog, and 114 tests. There are no
require cycles among the server modules (28 checked). The problems found were specific, listed below.

## Found and fixed

| # | Severity | Problem | Where |
| :-- | :--- | :--- | :--- |
| 1 | High | Any web page could POST to the local server (disconnect broker, switch provider, force polls) | `server.js` |
| 2 | High | A throw in the poll timer was an unhandled rejection, which ends the process; a throw in the tick timer was an uncaught exception | `flow-service.js` |
| 3 | High | With Zerodha as provider, alert outcomes got no prices (`ZERODHA_MCP_LIVE` not treated as live) | `flow-service.js` |
| 4 | Medium | With broker-priced live data, the first poll ran the demo warm-up and skipped the `confirmPolls` wait | `flow-service.js` |
| 5 | Medium | Opening a stock's detail replaced its cached candle tuples with objects, which ATR scaling and outcome tracking ignore | `flow-service.js` |
| 6 | Medium | Third-party stock text reached `innerHTML` unescaped | `tredye/client.js` |
| 7 | Medium | Order-block detection spent most of its time constructing `Intl` formatters | `market/hours.js` |
| 8 | Medium | Candle arrays were rebuilt and re-sorted for all stocks on every read | `engine/live-path.js` |
| 9 | Low | Pending tick batch could run against a closed database after `stop()` | `flow-service.js` |
| 10 | Low | Concurrent callers downloaded the instrument master in parallel; an empty download wiped the known list | `upstox/client.js` |
| 11 | Low | A WebSocket handshake that never answered had no timeout | `upstox/client.js` |
| 12 | Low | Tredye requests had no explicit timeout | `tredye/client.js` |
| 13 | Low | A slow event-stream reader buffered without limit | `server.js` |
| 14 | Low | `/api/stock/` decoded the symbol twice and failed on a literal `%` | `server.js` |
| 15 | Low | Font bundle asked for an uninstalled, unused family and left out the one the CSS uses | `fonts-bundle.js` |
| 16 | Low | One test failed on Windows because of path separators | `capture-preview.test.js` |
| 17 | — | `ws` 8.x advisory GHSA-37g9-w4hg-h9qr | lockfile |

## Found, not changed

> **Second pass:** the holiday list, the Upstox timeout, the backtest baseline and the event-stream
> size below have since been addressed. Current status: [OPTIMIZATION_REPORT.md](OPTIMIZATION_REPORT.md).
> This section records what the audit found.

### Needs attention soon

- **The holiday list covers 2026 only** (`src/market/hours.js`). From January 2027, holidays look like
  trading days, so alerts can fire on stale data. The server now warns at startup and `/api/health`
  reports `holidayCalendarCovered`. Add the 2027 list from NSE's official circular; dates were not
  guessed here.

### Reliability

- Upstox REST requests have no timeout in the live service. This is deliberate and asserted by an
  existing test, so it was left alone. Node's own limit (about 300 s) still applies, and a slow poll
  causes later polls to be skipped. `/api/health` shows `poll.runningForMs`. Recommend revisiting.
- Zerodha instrument-CSV, OAuth and SSE-POST requests have no explicit timeout.
- Reconnect backoff has no jitter (one client, so low value).

### Accuracy (not changed, to avoid altering signals without evidence)

- Tick batches reuse each stock's order-block result from the last poll, so distance and status on a
  card can be up to one poll old, and `primaryOB` can lag a flow-side flip. Alerts are unaffected
  (they run only after a fresh poll).
- Live detection and the backtest differ: live deduplication prefers unmitigated, then stronger blocks,
  while the backtest keeps the earlier one; live `str` can grow over the three impulse bars, while the
  backtest fixes it at the first qualifying bar.
- The backtest runner's "baseline" table uses the `zone25` stop and calls it the live behaviour. Live
  now uses 0.5 × ATR (`atr50`). The rule-trend charts already use `atr50`.
- Backtest minute-of-day is derived from the bar index, so a missing bar shifts later bars' times.
- Trades whose fill gaps through the stop are dropped rather than booked, a slight optimistic bias.
- The universe is today's F&O list (survivorship bias); the rule thresholds were chosen and reported
  on the same three months (in-sample); costs are one 0.05% figure with no separate slippage.
- **The repository's own [backtest](ORDER_BLOCK_BACKTEST.md) finds order-block retests net negative
  after costs.** Nothing in this work changes that.
- The live tape stamps ticks with arrival time, not exchange trade time.
- The tape-flow cache key ignores changes to a bar's high or low.

### Maintainability and efficiency

- `src/server/server.js` excludes `/api/events` from compression and sends the full state (about
  770 KB in the 218-stock benchmark) after every tick batch. The bundled page reads only the poll time
  and broker status from it. A slim event would be the largest remaining saving, but it changes the API
  contract, so it is a recommendation.
- Reminder, snooze, tracker and journal tables and methods have no route or UI.
- The `lucide` dependency is not imported anywhere.
- `flow-service.js` (about 1,800 lines) and `mobile-stack.js` (about 2,200) are large.
- Two HTML shells (static and Next.js) must be kept in step by hand.
