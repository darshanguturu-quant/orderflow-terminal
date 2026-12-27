# Architecture

A single Node.js process (Express + built-in `node:sqlite`) bound to `127.0.0.1`, serving a plain
HTML/JS dashboard. `src/app/` and `src/components/` are a second, optional Next.js shell that loads
the same client bundles; `npm run build` builds only that shell.

## Data flow

```mermaid
flowchart LR
  subgraph External
    T[Tredye data feed]
    U[Upstox REST + WebSocket V3]
    Z[Zerodha Kite MCP]
  end
  T -->|list, shards| S
  U -->|quotes, candles| S
  Z -->|quotes, candles| S
  U -->|ticks| LP
  Z -->|polled quotes| LP
  subgraph Service[TredyeFlowService]
    S[runPollCycle] --> LP[LivePathTracker<br/>1-minute tape]
    LP --> TF[tape-flow<br/>POC, CVD, buy %]
    TF --> F[flow: 5 checks,<br/>strength, ranking]
    S --> F
    F --> OB[order blocks<br/>+ quality]
    OB --> SIG[SignalEngine]
  end
  SIG --> DB[(SQLite)]
  SIG --> OUT[outcomes] --> DB
  F --> API[Express API + SSE]
  OB --> API
  API --> UI[Dashboard]
  BT[backtest-ob.js<br/>child process] --> TR[ob-rule-trend.json] --> API
```

## Modules

| Path | Responsibility |
| :--- | :--- |
| `src/index.js` | CLI flags (`--demo`, `--dry-run`), signal handling |
| `src/service/flow-service.js` | Orchestration: provider choice, polling, tick batching, settings, backfills, shutdown |
| `src/upstox/client.js` | OAuth/token, instruments, quotes, candles, WebSocket V3 and its retry and watchdog |
| `src/zerodha/` | MCP transport (HTTP, SSE, stdio), OAuth 2.1 PKCE, quote polling that mimics a feed |
| `src/tredye/client.js` | Optional order-flow list and shards, with a saved-snapshot fallback |
| `src/engine/` | Pure calculations: flow, order blocks, ranking, tape flow, aggressor split, OI build-up, outcomes, backtest, rule trend |
| `src/market/hours.js` | NSE session and holiday calendar (also served to the browser) |
| `src/store/db.js` | Schema, additive migrations, cached prepared statements |
| `src/server/server.js` | Routes, Host and same-origin checks, SSE, static bundles |
| `src/server/state-delta.js` | Status view and field-level patches ([EVENT_STREAM.md](EVENT_STREAM.md)) |
| `src/engine/backtest-validation.js` | Design and out-of-sample split for the backtest |
| `src/client/` | Dashboard and settings JavaScript/CSS, concatenated on the server |

## Execution paths

- **Startup:** load `.env` → open database → restore token, instruments, today's tape → listen → one poll → poll timer.
- **Poll (default 60 s):** stock list → broker quotes → shards → tape overrides shard candles → tape flow, futures OI, scoring → order blocks → alerts (market hours only for live data) → outcome tracking → broadcast.
- **Tick batch (every 900 ms while ticks arrive):** merge quotes → re-score → broadcast. No alerts are evaluated here.
- **Shutdown (SIGINT/SIGTERM):** stop timers and backfills → close broker feeds → close server and database.

## External APIs

| Service | Used for | Authentication |
| :--- | :--- | :--- |
| `data.tredye.com`, `www.tredye.com` | order-flow list, shards, login | optional cookie or password |
| `api.upstox.com`, `assets.upstox.com` | OAuth, quotes, candles, feed authorize, instruments | bearer token (instruments: none) |
| `mcp.kite.trade`, `api.kite.trade` | MCP tools, OAuth, instrument CSVs | OAuth / session |

## Database (`data/tredye-alerts.db`, WAL, `synchronous=NORMAL`)

| Table | Access pattern | Index |
| :--- | :--- | :--- |
| `alerts` | insert; latest 50 per state; last time per symbol+type | `(symbol,type,created_at)`, `(created_at)` |
| `alert_outcomes` | scan `TRACKING` each poll, update in one transaction; join for `/edge` | `(status,created_at)`, `(created_at)` |
| `flow_snapshots` | one row per live poll, pruned after 60 days | primary key `ts`, `(session_date)` |
| `settings` | one JSON row | primary key |
| `reminders`, `snoozes`, `tracker_positions`, `journal_entries` | no route or UI uses them | as declared |

No schema change was made by the optimization work; existing databases open unchanged.

## Design decisions from this work

- **Cache where inputs are identifiable.** `LivePathTracker.candles()` returns a cached array until the tape changes. Callers must not mutate it.
- **Do nothing for nobody.** With no dashboard connected, no state is built or serialized.
- **Sanitize third-party text once, at the Tredye client,** not at each of the page's many HTML sinks.
- **No new dependencies, workers or framework changes.** Profiling showed repeated work, not a need for parallelism.
