#!/usr/bin/env node
'use strict';

/**
 * Offline benchmark: a seeded 218-stock universe with a full session of 1-minute candles. No
 * network and no credentials; writes only to temporary directories. The data is synthetic and the
 * same every run, so numbers compare code versions on one machine. They say nothing about live
 * network or broker latency.
 *
 *   node scripts/benchmark.js [--runs 5] [--json out.json]
 *
 * Each run is a fresh process. Percentiles pool the samples of all runs; "p50 by run" shows how far
 * runs disagree. "cpu/wall" near 1 means the time is computation; well below 1 means waiting
 * (disk or the loopback socket).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const ROOT = path.join(__dirname, '..');
process.chdir(ROOT);

const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { detectOrderBlocks } = require('../src/engine/orderblocks');
const { sessionDay } = require('../src/engine/live-path');
// absent in versions before the delta stream: those runs skip its measurements
let delta = null;
try {
  delta = require('../src/server/state-delta');
} catch {}

const STOCKS = 218;
const BARS = 375;

function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function universe(day) {
  const random = rng(7);
  const base = Date.parse(`${day}T09:15:00+05:30`) / 1000;
  return Array.from({ length: STOCKS }, (_, i) => {
    const prev = 100 + random() * 4000;
    let px = prev;
    const candles = [];
    for (let m = 0; m < BARS; m++) {
      const o = px;
      px = Math.max(1, px * (1 + (random() - 0.5) * 0.004));
      candles.push([base + m * 60, o, Math.max(o, px) * (1 + random() * 0.001), Math.min(o, px) * (1 - random() * 0.001), px, Math.round(100 + random() * 5000)]);
    }
    const stock = {
      symbol: `SYM${String(i).padStart(3, '0')}`,
      name: `Stock ${i}`,
      sector: `Sector ${i % 12}`,
      ltp: Number(px.toFixed(2)),
      prev,
      chg_pct: Number((((px - prev) / prev) * 100).toFixed(2)),
      vwap: prev * (1 + (random() - 0.5) * 0.01),
      poc: prev * (1 + (random() - 0.5) * 0.01),
      buy_pct: 35 + random() * 30,
      cvd: Math.round((random() - 0.5) * 1e6),
      volume: 1e6,
      imb: (random() - 0.5) * 80,
      tv: 100,
    };
    return { stock, candles };
  });
}

const percentile = (sorted, q) => Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))].toFixed(3));
const sorted = a => [...a].sort((x, y) => x - y);

/** Raw timings plus the process CPU time they took. `kind` says what the path is expected to wait on. */
async function measure(kind, fn, n, warm = 3) {
  for (let i = 0; i < warm; i++) await fn(i);
  const samples = [];
  const cpu = process.cpuUsage();
  const start = performance.now();
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn(i);
    samples.push(performance.now() - t);
  }
  const wallMs = performance.now() - start;
  const used = process.cpuUsage(cpu);
  return { kind, samples, wallMs, cpuMs: (used.user + used.system) / 1000 };
}

/** A step that happens once per process. */
async function once(kind, fn) {
  return measure(kind, fn, 1, 0);
}

function get(port, url, headers = {}) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: url, headers }, res => {
        let bytes = 0;
        res.on('data', c => (bytes += c.length));
        res.on('end', () => resolve({ status: res.statusCode, bytes }));
      })
      .on('error', reject);
  });
}

async function worker() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-bench-'));
  const results = {};

  let service;
  results.serviceConstruct = await once('startup (disk + cpu)', () => (service = new TredyeFlowService({ demo: true, dbPath: path.join(dir, 'bench.db') })));
  results.firstDemoPoll = await once('startup (disk + cpu)', () => service.runPollCycle({ forceDemo: true }));

  // swap in the large universe with a full-day tape
  const day = sessionDay(Date.now());
  const data = universe(day);
  const s = service.state;
  s.stocksBySymbol.clear();
  s.detailBySymbol.clear();
  service.livePaths.bySymbol.clear();
  for (const { stock, candles } of data) {
    s.stocksBySymbol.set(stock.symbol, stock);
    service.livePaths.seed(stock.symbol, candles, Date.now());
    s.detailBySymbol.set(stock.symbol, { symbol: stock.symbol, candles: service.livePaths.candles(stock.symbol, Date.now(), 3), candle_min: 3 });
  }
  s.orderflowMeta = { asof: null, sources: [] };

  s.obBySymbol.clear();
  results.coldRecompute = await once('cpu', () => service.recomputeFromCurrentStocks());

  // the live tick path: ticks land on every stock, then the 900 ms batch recomputes
  let n = 0;
  const nowMs = Date.parse(`${day}T15:29:00+05:30`);
  results.tickBatchRecompute = await measure('cpu', () => {
    n++;
    for (const { stock } of data) service.livePaths.tick(stock.symbol, stock.ltp + (n % 3) * 0.05, nowMs, null);
    service.recomputeFromCurrentStocks();
  }, 40);

  results.orderBlockDetection218 = await measure('cpu', () => {
    for (const d of s.detailBySymbol.values()) detectOrderBlocks(d.candles, { maxBlocks: 6 });
  }, 20);

  results.pollOrderBlockPass = await measure('cpu', () => {
    s.obBySymbol.clear();
    service.recomputeFromCurrentStocks();
  }, 15);

  let json = '';
  results.publicStateSerialize = await measure('cpu', () => {
    json = JSON.stringify(service.getPublicState());
  }, 40);
  results.publicStateBytes = Buffer.byteLength(json);
  if (delta) results.statusViewBytes = Buffer.byteLength(JSON.stringify(delta.statusView(service.getPublicState())));

  results.funnelSnapshot = await measure('cpu', () => service.getOrderBlockFunnelSnapshot(), 40);

  // the delta stream: what one tick batch costs to diff and send, when a few or all stocks moved
  for (const moved of delta ? [20, STOCKS] : []) {
    const { diffState } = delta;
    let base = diffState(null, service.getPublicState()).base;
    let k = 0;
    const bytes = [];
    const move = () => {
      k++;
      for (const { stock } of data.slice(0, moved)) {
        stock.ltp = Number((stock.ltp + (k % 2 ? 0.05 : -0.05)).toFixed(2));
        service.livePaths.tick(stock.symbol, stock.ltp, nowMs, null);
      }
      service.recomputeFromCurrentStocks();
    };
    const samples = [];
    for (let i = 0; i < 20; i++) {
      move();
      const state = service.getPublicState();
      const t = performance.now();
      const out = diffState(base, state);
      const text = JSON.stringify(out.patch);
      samples.push(performance.now() - t);
      base = out.base;
      bytes.push(Buffer.byteLength(text));
    }
    results[`patchBytes${moved}Moved`] = percentile(sorted(bytes), 0.5);
    results[`diffAndSerialize${moved}Moved`] = { kind: 'cpu', samples };
  }

  const row = () => [data[0].stock.symbol, 1, 2, 3, 50, 'BULL', 3, 5, 60, 1, 1];
  results.sqliteAlertInsertAndCooldown = await measure('disk', i => {
    service.store.insertAlert({ symbol: 'X', type: 'IN_ZONE', title: 't', message: 'm' });
    service.store.getLastAlertTime('X', 'IN_ZONE');
    service.store.insertFlowSnapshot(Date.now() + i, day, Array.from({ length: STOCKS }, row));
  }, 100);

  const seed = id => ({
    alert_id: id, symbol: data[id % STOCKS].stock.symbol, type: 'IN_ZONE', side: 'BULL', dir: 1, entry_price: 100,
    created_at: Date.now(), session_date: '2099-01-01', status: 'TRACKING', mfe_pct: 0, mae_pct: 0, updated_at: Date.now(),
  });
  for (let i = 1; i <= 200; i++) service.store.insertOutcome(seed(i));
  results.updateOutcomes200 = await measure('disk', () => service.updateAlertOutcomes(), 20);

  const { server, broadcast } = createDashboardServer(service);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  for (const url of ['/api/state', '/api/ob/live/snapshot', '/static/ob/orderblock.js', '/vendor/fonts.css']) {
    let last;
    results[`http ${url}`] = await measure('loopback http', async () => (last = await get(port, url, { 'accept-encoding': 'gzip' })), 30);
    results[`http ${url}`].status = last.status;
    results[`http ${url}`].wireBytes = last.bytes;
  }
  results.broadcastNoClients = await measure('cpu', () => broadcast('state', service.getPublicState()), 20);

  results.rssMB = Number((process.memoryUsage().rss / 1048576).toFixed(1));
  results.heapUsedMB = Number((process.memoryUsage().heapUsed / 1048576).toFixed(1));

  server.close();
  server.closeAllConnections();
  service.stop();
  fs.rmSync(dir, { recursive: true, force: true });

  process.stdout.write(`\n@@${JSON.stringify(results)}\n`);
}

function combine(runs) {
  const out = {};
  for (const key of Object.keys(runs[0])) {
    const values = runs.map(r => r[key]);
    if (!values[0]?.samples) {
      out[key] = percentile(sorted(values), 0.5);
      continue;
    }
    const all = sorted(values.flatMap(v => v.samples));
    const runP50 = sorted(values.map(v => percentile(sorted(v.samples), 0.5)));
    const wall = values.reduce((s, v) => s + (v.wallMs || 0), 0);
    const cpu = values.reduce((s, v) => s + (v.cpuMs || 0), 0);
    out[key] = {
      kind: values[0].kind,
      n: all.length,
      p50ms: percentile(all, 0.5),
      // with few samples a high percentile is just the maximum, so it is left out
      p95ms: all.length >= 20 ? percentile(all, 0.95) : null,
      p99ms: all.length >= 100 ? percentile(all, 0.99) : null,
      maxMs: percentile(all, 1),
      p50ByRun: [runP50[0], runP50[runP50.length - 1]],
      // CPU time is only counted in steps of ~16 ms on Windows: too little wall time, no ratio
      cpuPerWall: wall >= 200 ? Number((cpu / wall).toFixed(2)) : null,
    };
    for (const extra of ['status', 'wireBytes']) if (values[0][extra] !== undefined) out[key][extra] = values[0][extra];
  }
  return out;
}

function main() {
  if (process.argv.includes('--worker')) return worker();
  const option = name => (process.argv.indexOf(`--${name}`) > 0 ? process.argv[process.argv.indexOf(`--${name}`) + 1] : undefined);
  const count = Math.max(1, Number(option('runs')) || 5);
  const runs = [];
  for (let i = 0; i < count; i++) {
    process.stderr.write(`run ${i + 1}/${count}\r`);
    const stdout = execFileSync(process.execPath, [__filename, '--worker'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
    runs.push(JSON.parse(stdout.slice(stdout.lastIndexOf('\n@@') + 3)));
  }
  const report = {
    environment: { node: process.version, platform: `${os.platform()} ${os.release()}`, cpu: os.cpus()[0]?.model, cores: os.cpus().length, runs: count, date: new Date().toISOString() },
    results: combine(runs),
  };
  console.log(JSON.stringify(report, null, 2));
  if (option('json')) fs.writeFileSync(path.resolve(ROOT, option('json')), JSON.stringify(report, null, 2));
}

Promise.resolve(main()).catch(err => {
  console.error(err);
  process.exit(1);
});
