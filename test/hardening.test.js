'use strict';

// Regression tests for reliability, security and data-integrity fixes. Offline: no real credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { UpstoxClient } = require('../src/upstox/client');
const { TredyeClient } = require('../src/tredye/client');
const { LivePathTracker } = require('../src/engine/live-path');
const { formatISTTime, getMarketStatus } = require('../src/market/hours');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-hard-'));

function makeService(extra = {}) {
  const dir = tmp();
  return new TredyeFlowService({
    dbPath: path.join(dir, 'db.sqlite'),
    upstox: { accessToken: '', tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') },
    ...extra,
  });
}

function request(port, { method = 'GET', url = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, res => {
      let body = '';
      res.on('data', c => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function withServer(controller, fn) {
  const { server, broadcast, clientCount } = createDashboardServer(controller);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    await fn(server.address().port, { broadcast, clientCount });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

test('cross-site pages cannot trigger state-changing endpoints', async () => {
  let disconnects = 0;
  const controller = { disconnectUpstox: () => (disconnects++, {}), getPublicState: () => ({}) };
  await withServer(controller, async port => {
    // a browser addresses the page it is on, so Host and a same-origin Origin always agree
    const post = headers => request(port, { method: 'POST', url: '/api/upstox/disconnect', headers: { host: `localhost:${port}`, ...headers } });
    assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({ origin: 'null' })).status, 403);
    assert.equal((await post({ 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post({ origin: 'http://localhost:1' })).status, 403, 'another local port is another origin');
    assert.equal(disconnects, 0);
    assert.equal((await post({ origin: `http://localhost:${port}`, 'sec-fetch-site': 'same-origin' })).status, 200);
    assert.equal((await post({ host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` })).status, 200);
    assert.equal((await post({})).status, 200, 'scripts and curl send no Origin');
    assert.equal(disconnects, 3);
  });
});

test('responses carry defensive headers', async () => {
  await withServer({ getPublicState: () => ({}) }, async port => {
    const res = await request(port, { url: '/api/state' });
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
  });
});

test('a symbol with a stray percent sign is a 404, not a server error', async () => {
  await withServer({ getStockDetail: async () => null }, async port => {
    assert.equal((await request(port, { url: '/api/stock/AB%2541' })).status, 404);
    assert.equal((await request(port, { url: '/api/stock/100%25' })).status, 404);
  });
});

test('broadcast drops a client that stops reading instead of buffering without limit', async () => {
  await withServer({ getPublicState: () => ({}) }, async (port, { broadcast, clientCount }) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/events' });
    req.on('error', () => {});
    await new Promise(r => req.on('response', res => (res.pause(), r())));
    assert.equal(clientCount(), 1);
    const big = 'x'.repeat(4 * 1024 * 1024);
    for (let i = 0; i < 12 && clientCount() > 0; i++) broadcast('state', big);
    assert.equal(clientCount(), 0);
    req.destroy();
  });
});

test('/api/health reports status without secrets', async () => {
  const service = makeService({ demo: true });
  service.upstox.accessToken = 'SECRET-TOKEN-VALUE';
  service.upstox.apiKey = 'SECRET-API-KEY';
  await service.runPollCycle({ forceDemo: true });
  await withServer(service, async port => {
    const res = await request(port, { url: '/api/health' });
    assert.equal(res.status, 200);
    assert.ok(!res.body.includes('SECRET'));
    const h = JSON.parse(res.body);
    assert.equal(h.ok, true);
    assert.equal(typeof h.poll.lastDurationMs, 'number');
    assert.equal(h.poll.errors, 0);
    assert.equal(typeof h.memory.rssMB, 'number');
  });
  service.stop();
});

test('a failing scheduled poll is recorded and does not become an unhandled rejection', async () => {
  const service = makeService({ demo: true });
  service.config.pollAlways = true; // whatever day this test runs
  service.runPollCycle = async () => {
    throw new Error('database is locked');
  };
  await service.scheduledPoll();
  assert.equal(service.state.lastError, 'database is locked');
  assert.equal(service.getHealth().poll.errors, 1);
  service.stop();
});

test('a failing tick batch does not throw out of its timer', async () => {
  const service = makeService({ demo: true });
  await service.runPollCycle({ forceDemo: true });
  let onTick;
  service.upstox.isConnected = () => true;
  service.upstox.startWebSocket = async (_s, cb) => ((onTick = cb), true);
  await service.ensureUpstoxWebSocket(['RELIANCE']);
  service.recomputeFromCurrentStocks = () => {
    throw new Error('boom');
  };
  onTick({ RELIANCE: { ltp: 1 } });
  await new Promise(r => setTimeout(r, 1100));
  assert.equal(service.state.lastError, 'boom');
  service.stop();
});

test('stop() cancels a pending tick batch so it cannot touch the closed database', async () => {
  const service = makeService({ demo: true });
  await service.runPollCycle({ forceDemo: true });
  let onTick;
  service.upstox.isConnected = () => true;
  service.upstox.startWebSocket = async (_s, cb) => ((onTick = cb), true);
  await service.ensureUpstoxWebSocket(['RELIANCE']);
  let ran = 0;
  service.recomputeFromCurrentStocks = () => ran++;
  onTick({ RELIANCE: { ltp: 1 } });
  service.stop();
  await new Promise(r => setTimeout(r, 1100));
  assert.equal(ran, 0);
});

test('Zerodha alert outcomes receive live prices', () => {
  const service = makeService({ demo: true });
  service.state.sourceMode = 'ZERODHA_MCP_LIVE';
  const now = Date.parse('2026-12-23T11:00:00+05:30');
  service.state.stocksBySymbol.set('ABC', { symbol: 'ABC', ltp: 110 });
  service.store.insertOutcome({
    alert_id: 1, symbol: 'ABC', type: 'IN_ZONE', side: 'BULL', dir: 1, entry_price: 100, created_at: now - 60000,
    session_date: '2026-12-23', status: 'TRACKING', mfe_pct: 0, mae_pct: 0, updated_at: now - 60000,
  });
  service.updateAlertOutcomes(now);
  assert.equal(service.store.listTrackingOutcomes()[0].mfe_pct, 10);
  service.stop();
});

test('the first live poll waits for confirmPolls like any other', async () => {
  const service = makeService({ now: () => Date.parse('2026-12-23T11:00:00+05:30') });
  const stocks = [{ symbol: 'ABC', sector: 'X', ltp: 110, prev: 100, chg_pct: 10, vwap: 105, poc: 105, buy_pct: 70, cvd: 5000, volume: 10000, imb: 40 }];
  service.client.fetchOrderFlow = async () => ({ open: true, asof: 1, sources: [], stocks });
  service.client.fetchOrderFlowShard = async () => null;
  service.getBrokerClient = () => ({ isConnected: () => false, activeFutures: () => [], getStatus: () => ({}) });
  service.client.hasCredentials = () => true;
  // a broker-priced live mode, as after Upstox quotes have been merged
  const real = service.setUniverseSource.bind(service);
  service.setUniverseSource = (...a) => {
    real(...a);
    service.state.sourceMode = 'UPSTOX_LIVE';
  };
  const out = await service.runPollCycle();
  assert.deepEqual(out.alerts.filter(a => a.type === 'NEW_STRONG_FLOW'), []);
  service.stop();
});

test('opening a stock detail keeps the cached candles usable by ATR and outcome tracking', async () => {
  const service = makeService({ demo: true });
  service.state.stocksBySymbol.set('ABC', { symbol: 'ABC', ltp: 101 });
  const bars = [{ ts: 1765944000000, iso: 'x', o: 100, h: 102, l: 99, c: 101, v: 5, oi: 0 }];
  service.getBrokerClient = () => ({ isConnected: () => true, fetchIntradayCandles: async () => bars, getStatus: () => ({}) });
  const res = await service.getStockDetail('ABC');
  assert.deepEqual(res.candles, bars, 'API response shape is unchanged');
  assert.deepEqual(service.state.detailBySymbol.get('ABC').candles, [[1765944000, 100, 102, 99, 101, 5]]);
  service.stop();
});

test('Tredye requests are bounded by default', () => {
  const dir = tmp();
  assert.equal(new TredyeClient({ cookieFile: path.join(dir, 'c') }).requestTimeoutMs, 15000);
});

test('concurrent instrument loads download once, and an empty download keeps the known list', async () => {
  const dir = tmp();
  const up = new UpstoxClient({ tokenFile: path.join(dir, 't'), instrumentsFile: path.join(dir, 'i') });
  const realFetch = global.fetch;
  let calls = 0;
  let records = [{ instrument_key: 'NSE_EQ|1', segment: 'NSE_EQ', instrument_type: 'EQ', trading_symbol: 'ABC', exchange_token: '1' }];
  global.fetch = async () => {
    calls++;
    await new Promise(r => setTimeout(r, 20));
    return { ok: true, arrayBuffer: async () => Buffer.from(JSON.stringify(records)) };
  };
  try {
    await Promise.all([up.ensureInstruments(), up.ensureInstruments(), up.ensureInstruments()]);
    assert.equal(calls, 1);
    records = [];
    await up.ensureInstruments(true);
    assert.equal(up.getInstrumentKey('ABC'), 'NSE_EQ|1');
  } finally {
    global.fetch = realFetch;
  }
});

test('markup in third-party stock text is stripped before it reaches the page', async () => {
  const dir = tmp();
  const client = new TredyeClient({ cookieFile: path.join(dir, 'c'), snapshotFile: path.join(dir, 's') });
  const realFetch = global.fetch;
  global.fetch = async url => ({
    ok: true,
    json: async () =>
      String(url).includes('flow.json') && !String(url).includes('orderflow')
        ? { stocks: [{ s: 'ABC', fo: true, g: '<img src=x onerror=alert(1)>' }] }
        : { stocks: [{ symbol: 'ABC', name: 'Dr. <b>Reddy\'s</b> M&M "Ltd"' }] },
  });
  try {
    const out = await client.fetchOrderFlow();
    assert.equal(out.stocks[0].name, "Dr. bReddy's/b M&M Ltd");
    assert.equal(out.stocks[0].sector, 'img src=x onerror=alert(1)');
  } finally {
    global.fetch = realFetch;
  }
});

test('cached candles are refreshed after every change to the tape', () => {
  const t = new LivePathTracker();
  const at = Date.parse('2026-12-23T10:00:00+05:30');
  t.tick('A', 100, at, 10);
  const first = t.candles('A', at);
  assert.equal(t.candles('A', at), first, 'unchanged tape returns the cached array');
  t.tick('A', 100, at + 1000, 10);
  assert.equal(t.candles('A', at), first, 'a repeat tick changes nothing');
  t.tick('A', 101, at + 2000, 15);
  assert.deepEqual(t.candles('A', at)[0].slice(1), [100, 101, 100, 101, 5]);
  t.seed('A', [[at / 1000 + 60, 101, 103, 101, 102, 7]], at + 60000);
  assert.equal(t.candles('A', at + 60000).length, 2);
});

test('IST time formatting matches the previous output, including bad input', () => {
  assert.equal(formatISTTime(Date.parse('2026-12-23T09:15:00+05:30')), '09:15');
  assert.equal(formatISTTime(Date.parse('2026-12-23T15:05:00+05:30') / 1000), '15:05');
  assert.equal(formatISTTime(0), '—');
  assert.equal(formatISTTime('abc'), 'Invalid Date');
});

test('the holiday calendar says whether it covers a year', () => {
  assert.equal(getMarketStatus(new Date('2026-12-23T11:00:00+05:30')).holidayCalendarCovered, true);
  assert.equal(getMarketStatus(new Date('2028-01-26T11:00:00+05:30')).holidayCalendarCovered, false);
});
