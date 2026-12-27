# Live data architecture

How broker data reaches the Live Market Testing page. The page adds views over state the app already keeps. It opens no connection or subscription of its own.

```
Upstox WebSocket V3 (full mode)          Zerodha Kite MCP (quote polling, 3 s)
  + REST quotes at each poll (60 s)
              │                                        │
              ▼                                        ▼
     AggressorTracker (buy / sell / unknown estimate, per stock)
              │
     flow-service: mergeUpstoxTicks ──► rxAt, day OHLC, FlowHistory (1 sample / minute)
              │            └──────────► LivePathTracker (1-minute candles, saved each minute)
              ▼
   ranking, order blocks, SignalEngine ──► alerts + alert_context (SQLite)
              │
              ▼
   service/lab.js (read-only views) ──► GET /api/lab/* ──► /live (asks every 2 s)
```

## Parts added

| File | Job |
| :--- | :--- |
| `src/service/lab.js` | Mode and freshness labels, watchlist rows, stock view, alert context |
| `src/service/lab-replay.js` | Past sessions, loaded into local variables only |
| `src/server/lab-routes.js` | `/live` and the GET routes below |
| `src/engine/candles.js`, `block-view.js`, `replay.js`, `flow-history.js` | Aggregation, display status, causal replay, per-minute flow |
| `src/server/public/live.*` | The page and its canvas chart (no chart library) |

Changes to existing code: `mergeUpstoxTicks` records data time, day OHLC and a flow sample; `SignalEngine.explain` and `ruleConditions` are read-only; a new `alert_context` table; the terminal's clock reads CLOSED when NSE is closed. Detection, scoring and alert rules are unchanged.

## API

All GET, all localhost only, none changes anything.

| Route | Returns |
| :--- | :--- |
| `/api/lab/universe` | Stock list and mode |
| `/api/lab/snapshot?symbols=A,B` | Mode, diagnostics, one row per stock (max 100) |
| `/api/lab/stock/:symbol?tf=1\|3\|5\|15&since=t` | Quote, candles, blocks, flow, rule explanation. `since` trims candles and flow samples |
| `/api/lab/alerts?symbols=&side=` | Alerts with context and 15-minute outcome. Demo alerts are left out unless in demo mode |
| `/api/lab/replay/sessions`, `/api/lab/replay?symbol=&day=` | Finished sessions; candles, frames, events, recorded alerts |

## Rules that keep the page honest

- **LIVE** needs a real stock list, a connected broker, an open market and data within 90 s. The server decides; the page only shows it. If the page cannot reach the server it shows NOT LIVE.
- Live candles come only from the broker tape, never from a saved Tredye candle shard. Sample candles are used only in demo mode.
- Order blocks always come from `locateActionableOB` on closed 3-minute candles.
- Build-up and OI change are shown only when they come from futures open interest.
- Replay never writes to service state, the live tape or alerts.

## Subscriptions and limits

The app subscribes once to the F&O stocks and their near and next-month futures: about 650 keys in `full` mode, capped in code at 500 stocks and 1,500 keys. Upstox documents 2 connections per user (5 with Plus) and, for `full` mode, 2,000 keys alone or 1,500 combined ([market data feed](https://upstox.com/developer/api-documentation/v3/get-market-data-feed); read through a search summary on 27 Dec 2026, so confirm on the page). Selecting stocks changes none of this.

The only broker requests the page can cause are replay candle fetches: one per stock and day, cached (40 entries).

## Storage

- 1-minute tape: `data/live-candles/<day>.json`, rewritten at most once a minute (existing).
- Flow samples: memory only, today only. 220 stocks over a full session is about 8.5 MB. Lost on restart.
- `alert_context`: one row per alert. No other new writes.

## Cost (simulated feed)

`npm run benchmark:lab`: 220 synthetic stocks, one session of ticks, Windows 11, Node 24. Not a market measurement.

| Stocks monitored | Snapshot build p50 / p95 | Response (gzip) |
| ---: | :--- | :--- |
| 10 | 4.5 / 5.4 ms | 1.0 KB |
| 25 | 10.8 / 11.8 ms | 1.6 KB |
| 50 | 21.1 / 22.7 ms | 2.6 KB |
| 100 | 42.9 / 47.7 ms | 4.4 KB |

- Selected-stock view: 1.0 ms; 11.5 KB full, 1.7 KB incremental (gzip).
- Added work per tick batch: 0.13 ms.
- Memory growth while building a full session (tape plus flow samples): 65–97 MB across two runs.
- Headless Edge, 10–100 rows: script under 3 ms and layout about 2–15 ms per refresh across two runs; no page errors.

The snapshot runs on the server's one thread. At 100 stocks it holds it for about 43 ms every 2 s for each open tab, which delays tick handling by up to that much. Use one tab, or fewer stocks, if that matters. It is not cached between tabs.
