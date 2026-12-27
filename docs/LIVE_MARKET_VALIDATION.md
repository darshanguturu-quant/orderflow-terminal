# Live market validation

## Status: NOT validated against a real broker

No broker credentials were used, and the work was done on Sunday 27 Dec 2026 with NSE closed. Nothing below is evidence of behaviour with real market data.

## Tested without a broker

| Area | How | Result |
| :--- | :--- | :--- |
| Full test suite | `npm test` | 170 pass |
| Mode and freshness labels | Mocked broker, injected clock | LIVE only when all conditions hold |
| No look-ahead in replay | Session cut at several points gives identical earlier frames | Pass |
| Rule explanation vs alert engine | Combinations of flow, zone status and distance | Agree |
| Replay isolation | State compared before and after; one broker request per day | Pass |
| No broker requests from live views | Stubbed broker calls counted | None |
| Page in a browser | Headless Edge on sample and simulated data | Renders; only a missing favicon and expected errors after the server was stopped |
| Check script | Against the simulated feed | Fails as it should (not live, no feed, no trades) |
| Cost at 10–100 stocks | Simulated ticks | [LIVE_DATA_ARCHITECTURE.md](LIVE_DATA_ARCHITECTURE.md) |

## Live checklist (to be filled in)

Run `npm start`, open `/live`, and during market hours run `npm run live-check -- RELIANCE,HDFCBANK,SBIN`.

Date and time: ______  Broker: ______

| # | Check | Result | Notes |
| ---: | :--- | :--- | :--- |
| 1 | `live-check` passes | | |
| 2 | Stock list is the full F&O list, not sample | | |
| 3 | Price, day high/low, previous close and volume match the broker terminal (5 stocks) | | |
| 4 | 5-minute candles match the broker chart, after at least one backfill (15 min) | | |
| 5 | Stocks updating (60 s) is close to the list size | | |
| 6 | Disconnect the network: badge becomes NOT LIVE within about 90 s, then recovers | | |
| 7 | Futures OI and build-up appear and look plausible | | |
| 8 | Aggressor coverage percentage grows through the session | | |
| 9 | An alert fires; its saved conditions match what you see | | |
| 10 | At 15:30 the badge changes to NOT LIVE (market closed) | | |
| 11 | Next day, replay of this session loads | | |
| 12 | Full session: memory in `/api/health` stays steady, event-loop delay p99 acceptable | | |

## Known gaps

- Only F&O stocks can be monitored.
- The trade-side split is an estimate from snapshots. Its accuracy against exchange trades is unmeasured.
- Zerodha mode has no live test of any kind for this page; it shares the same views.
- Replay cannot rebuild past alerts or order flow; it shows only what the app recorded.
- Upstox limits on how far back 1-minute candles go were not checked.
- A demo alert raised shortly before a live session can hold back a live alert of the same stock and type for the 20-minute cooldown.
