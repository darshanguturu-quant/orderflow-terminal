'use strict';

/**
 * Live Lab cost with 10 / 25 / 50 / 100 monitored stocks, on a SIMULATED feed: 218 synthetic stocks,
 * one full session of ticks, a seeded random walk. No broker, no network, no real market data.
 *
 *   node scripts/benchmark-lab.js            measure and print
 *   node scripts/benchmark-lab.js --serve 4600   serve the synthetic state (for browser timing)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { sessionDay, sessionCloseMs } = require('../src/engine/live-path');
const lab = require('../src/service/lab');
const FNO = require('../src/market/fno-sectors.json');

let seed = 42;
const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

function build() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-bench-'));
  const svc = new TredyeFlowService({
    dryRun: true,
    dbPath: path.join(tmp, 'flow.db'),
    envPath: path.join(tmp, 'none.env'),
    marketProvider: 'upstox',
    upstox: { tokenFile: path.join(tmp, 'up.json'), instrumentsFile: path.join(tmp, 'ins.json') },
  });
  svc.upstox.isConnected = () => true;
  svc.simulated = false; // set when served, so a simulated feed is never shown as live
  svc.state.sourceMode = 'UPSTOX_LIVE';
  svc.state.universeSource = 'BROKER';

  // a moment inside the latest session, so the tape and every clock-based lookup agree
  const day = sessionDay(Date.now());
  const now = sessionCloseMs(day) - 30000;
  const open = Date.parse(`${day}T09:15:00+05:30`);
  const symbols = Object.keys(FNO).sort();
  const price = new Map(symbols.map(s => [s, 100 + rand() * 3000]));
  const volume = new Map(symbols.map(s => [s, 0]));
  for (const symbol of symbols) svc.state.stocksBySymbol.set(symbol, { symbol, name: FNO[symbol].name, sector: FNO[symbol].sector, listSrc: 'BROKER' });

  const step = (symbol, at) => {
    const p = price.get(symbol) * (1 + (rand() - 0.5) * 0.004);
    price.set(symbol, p);
    volume.set(symbol, volume.get(symbol) + Math.floor(100 + rand() * 5000));
    svc.livePaths.tick(symbol, Number(p.toFixed(2)), at, volume.get(symbol));
  };
  const rss0 = process.memoryUsage().rss;
  for (let minute = 0; minute < 375; minute++) {
    for (const symbol of symbols) {
      for (const sec of [0, 15, 30, 45]) step(symbol, open + minute * 60000 + sec * 1000);
      const ltp = Number(price.get(symbol).toFixed(2));
      svc.flowHistory.record(symbol, open + minute * 60000, { buy: minute * 500, sell: minute * 450, unknown: minute * 10, imb: 1, ltp });
    }
  }
  for (const symbol of symbols) {
    Object.assign(svc.state.stocksBySymbol.get(symbol), { ltp: Number(price.get(symbol).toFixed(2)), prev: 1000, chg_pct: Number(((rand() - 0.5) * 6).toFixed(2)), volume: volume.get(symbol) });
    const candles = svc.livePaths.candles(symbol, now, 3);
    svc.state.detailBySymbol.set(symbol, { symbol, candles, candle_min: 3 });
  }
  svc.recomputeFromCurrentStocks();
  for (const s of svc.state.stocksBySymbol.values()) s.rxAt = now - 1000;
  return { svc, symbols, now, tmp, sessionGrowthMB: Math.round((process.memoryUsage().rss - rss0) / 1048576) };
}

function time(fn, runs) {
  const ms = [];
  for (let i = 0; i < runs; i++) {
    const t = process.hrtime.bigint();
    fn();
    ms.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  ms.sort((a, b) => a - b);
  const at = q => Number(ms[Math.min(ms.length - 1, Math.floor(ms.length * q))].toFixed(2));
  return { p50: at(0.5), p95: at(0.95) };
}

const bytes = value => {
  const text = JSON.stringify(value);
  return { raw: Buffer.byteLength(text), gzip: zlib.gzipSync(text).length };
};

function measure() {
  const { svc, symbols, now, tmp, sessionGrowthMB } = build();
  const out = { simulated: true, universe: symbols.length, sessionMinutes: 375, sessionGrowthMB, selections: {} };
  for (const n of [10, 25, 50, 100]) {
    const picked = symbols.slice(0, n);
    lab.snapshot(svc, picked, now); // warm up
    out.selections[n] = { snapshotMs: time(() => lab.snapshot(svc, picked, now), 100), snapshotBytes: bytes(lab.snapshot(svc, picked, now)) };
  }
  const sym = symbols[0];
  out.stockView = {
    fullMs: time(() => lab.stockDetail(svc, sym, { tf: 1, now }), 100),
    fullBytes: bytes(lab.stockDetail(svc, sym, { tf: 1, now })),
    incrementalBytes: bytes(lab.stockDetail(svc, sym, { tf: 1, since: now / 1000 - 180, now })),
  };
  // the part the lab adds to every tick batch: a data time and one flow sample per stock
  out.flowSamplePerBatchMs = time(() => {
    for (const s of symbols) svc.flowHistory.record(s, now, { buy: 1, sell: 1, unknown: 0, imb: 1, ltp: 1 });
  }, 200);
  svc.store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  return out;
}

async function serve(port) {
  const { svc, now } = build();
  svc.simulated = true;
  // the page's requests are answered as of the simulated moment, so the feed reads as current
  const realSnapshot = lab.snapshot;
  const realDetail = lab.stockDetail;
  lab.snapshot = (s, symbols) => realSnapshot(s, symbols, now);
  lab.stockDetail = (s, symbol, opts) => realDetail(s, symbol, { ...opts, now });
  const { server } = createDashboardServer(svc);
  server.listen(port, '127.0.0.1', () => console.log(`SIMULATED data on http://localhost:${port}/live`));
}

if (require.main === module) {
  const at = process.argv.indexOf('--serve');
  if (at > -1) serve(Number(process.argv[at + 1]) || 4600);
  else console.log(JSON.stringify(measure(), null, 2));
}

module.exports = { build, measure };
