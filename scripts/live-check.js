'use strict';

/**
 * Checks a RUNNING app during market hours and prints what passed. It only reads the app's own
 * /api/lab/* on localhost: no credentials, no broker calls of its own, no orders.
 *
 *   node scripts/live-check.js RELIANCE,HDFCBANK,SBIN [--port 4600] [--wait 60]
 *
 * Exit code 0 only when every check passed.
 */

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i > -1 ? Number(args[i + 1]) : fallback;
};
const port = option('--port', 4600);
const waitSec = option('--wait', 60);
const symbols = (args[0] && !args[0].startsWith('--') ? args[0] : 'RELIANCE,HDFCBANK,ICICIBANK,SBIN,INFY').toUpperCase().split(',');

const get = async url => {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { headers: { Host: `localhost:${port}` }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
};

let failed = 0;
const check = (ok, label, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `: ${detail}` : ''}`);
};

(async () => {
  const snap = () => get(`/api/lab/snapshot?symbols=${encodeURIComponent(symbols.join(','))}`);
  const stock = s => get(`/api/lab/stock/${encodeURIComponent(s)}?tf=1`);
  const first = await snap();
  const d = first.diagnostics;
  console.log(`Live check ${new Date().toISOString()} · ${d.broker} · ${symbols.join(', ')}`);
  check(first.mode.mode === 'LIVE', 'Mode is LIVE', `${first.mode.mode} ${first.mode.reason || ''}`);
  check(d.connected, 'Broker connected');
  check(d.feedRunning, 'Live feed running', d.feedError || d.transport);
  check(d.universeSource !== 'SAMPLE' && d.universe > 100, 'Real stock list', `${d.universe} stocks from ${d.universeSource}`);
  const before = {};
  for (const s of symbols) before[s] = await stock(s).catch(() => null);

  console.log(`Waiting ${waitSec}s to see the data move…`);
  await new Promise(r => setTimeout(r, waitSec * 1000));

  const second = await snap();
  for (const row of second.rows) {
    check(row.state === 'LIVE', `${row.symbol} data is current`, `${row.state}${row.ageSec === null || row.ageSec === undefined ? '' : `, ${row.ageSec}s old`}, LTP ${row.ltp}`);
    const a = before[row.symbol];
    const b = await stock(row.symbol).catch(() => null);
    if (!a || !b) {
      check(false, `${row.symbol} detail loads`);
      continue;
    }
    check(b.candles?.length > 0, `${row.symbol} has session candles`, `${b.candles?.length || 0} one-minute candles`);
    check(b.quote.lastTradeAt > (a.quote.lastTradeAt || 0), `${row.symbol} traded during the wait`, b.quote.lastTradeAt ? new Date(b.quote.lastTradeAt).toISOString() : 'no trade time');
    check(Boolean(b.orderFlow.aggressor), `${row.symbol} has a trade-side estimate`, b.orderFlow.aggressor ? `${b.orderFlow.aggressor.coveragePct}% of volume` : 'none yet');
  }
  console.log(failed ? `${failed} check(s) failed.` : 'All checks passed.');
  console.log('Still to compare by eye: price, day high/low and volume against your broker terminal.');
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error(`FAIL  could not query the app on port ${port}: ${err.message}. Is "npm start" running?`);
  process.exit(1);
});
