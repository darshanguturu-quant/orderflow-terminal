# Testing report

| | Tests | Pass | Fail |
| :--- | ---: | ---: | ---: |
| Before (`c3c9d17`, Windows) | 114 | 113 | 1 |
| After first pass | 131 | 131 | 0 |
| After second pass | 159 | 159 | 0 |
| After Live Market Testing (`test/live-lab.test.js`) | 170 | 170 | 0 |

`npm test` runs offline with fixtures and stubbed `fetch`; no broker credentials and no orders.

The baseline failure was `findChrome` comparing POSIX paths with Windows ones. The test now
normalizes separators; the function is unchanged and the assertions are the same.

No other existing test was edited or removed. One of them (the Upstox timeout being opt-in) rejected a
change made during this work, and the change was withdrawn.

## New: `test/hardening.test.js` (17 tests)

Written before the fixes: 15 failed against the old code, and 2 (candle cache refresh, time formatting)
are guards that the optimized code must keep behaving as before. Test setup was then corrected in two
of them, and the Upstox default-timeout assertion was removed for the reason above.

Covered: cross-site requests, headers, stray `%` in a symbol, event-stream backpressure,
`/api/health` without secrets, a failing poll, a failing tick batch, shutdown with a pending batch,
Zerodha outcomes, first-poll confirmation, stock-detail candle cache, Tredye timeout, instrument
download sharing and empty download, markup stripping, candle cache invalidation, time formatting,
holiday coverage.

## Second pass (28 tests)

| File | Covers |
| :--- | :--- |
| `calendar.test.js` | 2027 holidays, list validity, mid-year overrides on server and page |
| `upstox-timeout.test.js` | stalled headers and bodies against a local server, recovery, single token exchange, configuration |
| `upstox-ws.test.js` | unanswered handshake, stalled authorize, drop and resubscribe, flapping, dead connection, bad frames, overtaken attempt |
| `event-stream.test.js` | patch round trips, default stream unchanged, status view, late joiners |
| `backtest-validation.test.js` | no look-ahead, period split, verdicts, offline runner on synthetic data |

One assertion from the first pass moved from 2027 to 2028 (the year without a calendar). Two new tests
were wrong at first and were fixed: trades were matched by bar only, and a 150 ms timeout could fire
before the request arrived under load.

These use mock servers. They show the code's behaviour, not Upstox's.

## Other checks

- `npm run build`: succeeded before and after the changes.
- `npm audit`: 1 high before, 0 after.
- `npm run demo`: pages, API routes, bundles and fonts returned 200; cross-site POST returned 403.
- `node src/index.js --demo --dry-run`: printed setups and alerts.
- Headless Edge load of the demo dashboard: rendered, all three font families loaded, only error a
  missing `favicon.ico`. The same load of the old code had the same layout and 971 DOM nodes, but did not
  load Barlow Condensed.

## Gaps

No live-provider, real reconnection, process-kill, disk-failure or browser performance tests. HTTP 429,
403, invalid token and WebSocket retry cases rely on the existing suite. There is no coverage
measurement or linter in the repository.
