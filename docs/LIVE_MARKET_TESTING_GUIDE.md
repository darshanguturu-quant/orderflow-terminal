# Live Market Testing guide

The Live Market Testing page (`http://localhost:4600/live`) lets you pick NSE F&O stocks and watch prices, order flow, order blocks and alerts. It is for research and manual review. The app has no code that places orders.

It has not yet been run against a real broker connection. See [LIVE_MARKET_VALIDATION.md](LIVE_MARKET_VALIDATION.md).

NSE trades 09:15–15:30 IST on trading days. Start the app a few minutes before 09:15.

## 1. Configure Upstox

1. Install Node.js 22.5 or later, then run `npm install` in the project folder.
2. Sign in to [Upstox Developer Apps](https://account.upstox.com/developer/apps), open the **Analytics** tab and generate an **Analytics Token**. It is read-only, lasts one year, and generating a new one revokes the previous one.
3. Run `npm start` (not `npm run demo`).
4. Open `http://localhost:4600/app/settings`, paste the token under **One-Time Login** and press **Save 1-Year Token**.

The token is saved in `.env` on your machine. Do not paste it into chats, issues or commits.

A Tredye login is not needed. Without one, the stock list is every stock your broker lists futures for.

**Zerodha instead:** on the Settings page use **Login via Kite MCP**, then **Verify & Activate MCP**. Zerodha data arrives by polling every 3 seconds, not over a WebSocket, so the order-flow estimate is coarser.

## 2. Connect the live feed

Open `http://localhost:4600/live`. The feed starts by itself once a broker is connected.

The badge at the top tells you what you are looking at:

| Badge | Meaning |
| :--- | :--- |
| **LIVE** | Broker connected, NSE open, data received in the last 90 seconds |
| **NOT LIVE** | Disconnected, market closed, no recent data, app not responding, or monitoring stopped. The text beside it says which |
| **DEMO** | Built-in sample data |
| **REPLAY** | A past session |

Each stock also carries its own tag:

| Tag | Data age |
| :--- | :--- |
| LIVE | 15 seconds or less |
| DELAYED | 16–90 seconds |
| STALE | over 90 seconds. The price is greyed: do not read it as current |

A stock that rarely trades can show DELAYED while the feed is healthy. The line under the header shows broker, feed, last data time, how many stocks updated in the last minute, errors and reconnects.

## 3. Select stocks

- Type a symbol or company name in the search box and press Enter, or click a result.
- The quick-pick buttons add common names that are in your broker's list.
- Up to 100 stocks. The × removes one. The list is remembered in your browser.
- Only F&O stocks can be selected: that is what the app subscribes to.

Adding a stock costs the broker nothing, because the app already subscribes to the whole F&O list on one connection. This list is separate from the **watchlist** rule on the Settings page, which limits which stocks can alert.

**Stop monitoring** freezes the page. The app's feed and alerts keep running.

## 4. Monitor price movement

Click a stock in the list. You get price, change, open/high/low, previous close, volume, VWAP, POC, CVD, buy %, book imbalance and, when Upstox has sent them, futures open interest and build-up. The small grey text under a value says where it came from, and whether it is an estimate.

Chart:

- 1, 3, 5 or 15 minute candles for today's session (or the last session when the market is closed).
- Drag to move back, scroll to zoom, **Latest** to return.
- The dashed candle is still forming.
- A dot under the chart is a slot with no trades or no data. It is left empty, not filled in.
- VWAP and POC lines are worked out from the candles, so they can differ a little from the broker's figures.
- The app re-fetches candles about every 15 minutes while trading. That can correct a completed candle built from partial ticks. A candle's close built from ticks is kept as it was.

## 5. Inspect order flow

- **Aggressive buy / sell / unknown** is an estimate. The app sees snapshots, not every trade, and gives each step of volume one side. It counts only from when the feed connected; the coverage percentage says how much of the day that is.
- **Book buy / sell quantity and imbalance** are resting orders. They are not trades and can be withdrawn.
- **Net aggressor volume by minute** shows how pressure has changed since the app started.
- **Volume at price** splits that classified volume by price.
- The five check chips are the ones the app scores flow with.

## 6. Read order blocks

A bullish block is the last down candle before a sharp rise that broke recent highs. A bearish block is the reverse. The zone is that candle's low to high. Blocks are detected on closed **3-minute** candles whatever timeframe the chart shows, so a block appears only after the move that confirms it has closed.

| Status | Meaning |
| :--- | :--- |
| UNTESTED | Price has not come back to the zone |
| APPROACHING | Untested or held, and within the proximity setting (0.5% by default) |
| IN_ZONE | Price is inside it now |
| RETESTED_HELD | Price came back and the zone held |
| MITIGATED | Price came back and the zone no longer counts as usable |
| INVALIDATED | A candle closed through the far side |

**Width/ATR** compares the zone with the average candle. **Quality** (0–100) ranks blocks; the notes in brackets say what lowered it. The app's own [backtest](ORDER_BLOCK_BACKTEST.md) found retests lose money after costs, so treat a zone as something to study, not a trade signal.

## 7. Inspect alerts

**Why this stock does or does not alert** lists each rule with the value it sees:

- Only the top 5 stocks per side are checked for alerts (the Top-N rule). Monitoring a stock does not make it alert.
- `NEW_STRONG_FLOW` needs strong flow on 2 polls in a row, so nothing fires on the first poll.
- After an alert the same stock and type is quiet for 20 minutes.

**Alert history** shows alerts for your monitored stocks: time, price then and now, flow, setup score, zone, mode and data age at detection, and the move 15 minutes later. Hover a row for the message and the conditions.

## Replay a past session

Open **Replay**, pick a stock and day, press **Load**, then **Play** or drag the slider. Each moment uses only candles that had closed by then.

The events table (block detected, touched, invalidated) is computed from price. It is not a list of alerts: past book and trade-side data cannot be rebuilt from candles. The last table shows what the app actually recorded that day, if it was running live.

## 8. Troubleshoot disconnections

| What you see | What to do |
| :--- | :--- |
| NOT LIVE, "No broker is connected" | Open Settings. A daily OAuth token expires each day; use the Analytics Token |
| Feed down, `HTTP 403` | Upstox allows 2 live-feed connections per user. Close other apps using the account. The app waits 1–15 minutes between tries; saving the token again retries at once |
| Feed running, "Stocks updating" falls to near 0 | The app reconnects by itself after about 45 seconds. Watch the Reconnects count |
| Rate limited until … | Wait. The app backs off on its own. Avoid loading many replay days in a row |
| "The app is not responding" | Check the `npm start` window. The page recovers when the app does |
| Stock list says DEMO or sample | The broker's instrument list has not loaded or no broker is connected |
| No trade-side estimate | It needs live ticks since this start, during market hours |
| No futures OI or build-up | Upstox history for futures is fetched after the candle backfill; wait a few minutes |

`http://localhost:4600/api/health` gives the same diagnostics as JSON, without tokens.

## Check a live session

With the app running during market hours:

```bash
npm run live-check -- RELIANCE,HDFCBANK,SBIN
```

It reports whether the mode is LIVE, the feed is running, data is current, trades are arriving and a trade-side estimate exists. It waits 60 seconds. Then compare price, day high/low and volume with your broker terminal and record the result in [LIVE_MARKET_VALIDATION.md](LIVE_MARKET_VALIDATION.md).
