'use strict';

// Upstox REST requests against a local server that stalls. The limit is off unless configured.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { UpstoxClient } = require('../src/upstox/client');

const API = 'https://api.upstox.com';

/** mode: 'ok' | 'no-headers' | 'half-body' */
async function fakeUpstox(t) {
  const srv = { mode: 'ok', hits: 0, body: { data: { candles: [] } } };
  const server = http.createServer((_req, res) => {
    srv.hits += 1;
    if (srv.mode === 'no-headers') return;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (srv.mode === 'half-body') return void res.write('{"data":');
    res.end(JSON.stringify(srv.body));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => realFetch(String(url).replace(API, `http://127.0.0.1:${server.address().port}`), opts);
  t.after(() => {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
  });
  return srv;
}

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-to-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function client(t, options = {}) {
  const dir = tmp(t);
  return new UpstoxClient({
    tokenFile: path.join(dir, 't.json'),
    instrumentsFile: path.join(dir, 'i.json'),
    accessToken: 'test-token',
    requestTimeoutMs: 750,
    ...options,
  });
}

for (const mode of ['no-headers', 'half-body']) {
  test(`a request stalled with ${mode} fails with a clear timeout, and the next one succeeds`, async t => {
    const srv = await fakeUpstox(t);
    const up = client(t);
    srv.mode = mode;
    await assert.rejects(up.apiRequest('/v2/x'), { name: 'TimeoutError', message: 'Upstox request timed out after 750 ms' });
    assert.equal(up.lastError, 'Upstox request timed out after 750 ms');
    assert.equal(up.authFailed, false, 'a slow API is not a bad token');
    assert.equal(srv.hits, 1, 'not retried by the client');
    srv.mode = 'ok';
    assert.deepEqual(await up.apiRequest('/v2/x'), srv.body);
    assert.equal(up.lastError, null);
  });
}

test('a stalled candle request releases its slot and keeps the last good candles', async t => {
  const srv = await fakeUpstox(t);
  const up = client(t);
  up.ensureInstruments = async () => {};
  up.getInstrumentKey = () => 'NSE_EQ|X';
  srv.body = { data: { candles: [['2026-12-23T09:15:00+05:30', 1, 2, 1, 2, 10, 0]] } };
  const first = await up.fetchOneDayCandles('X', 5, { ttlMs: 0 });
  assert.equal(first.length, 1);
  srv.mode = 'no-headers';
  assert.deepEqual(await up.fetchOneDayCandles('X', 5, { ttlMs: 0 }), first);
  assert.equal(up.candleInFlight.size, 0);
});

test('a stalled token exchange gives up once: an authorization code is never sent twice', async t => {
  const srv = await fakeUpstox(t);
  const up = client(t, { apiKey: 'k', apiSecret: 's', redirectUri: 'http://localhost/cb' });
  srv.mode = 'no-headers';
  await assert.rejects(up.exchangeCode('code'), { name: 'TimeoutError' });
  assert.equal(srv.hits, 1);
});

test('the dashboard takes the limit from UPSTOX_REQUEST_TIMEOUT_MS, and has none by default', t => {
  const { TredyeFlowService } = require('../src/service/flow-service');
  const build = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-to-'));
    const s = new TredyeFlowService({ demo: true, dbPath: path.join(dir, 's.db') });
    const limit = s.upstox.requestTimeoutMs;
    s.stop(); // closes the database, so Windows lets the directory go
    fs.rmSync(dir, { recursive: true, force: true });
    return limit;
  };
  const before = process.env.UPSTOX_REQUEST_TIMEOUT_MS;
  t.after(() => {
    if (before === undefined) delete process.env.UPSTOX_REQUEST_TIMEOUT_MS;
    else process.env.UPSTOX_REQUEST_TIMEOUT_MS = before;
  });
  delete process.env.UPSTOX_REQUEST_TIMEOUT_MS;
  assert.equal(build(), 0);
  process.env.UPSTOX_REQUEST_TIMEOUT_MS = '15000';
  assert.equal(build(), 15000);
  process.env.UPSTOX_REQUEST_TIMEOUT_MS = 'soon';
  assert.equal(build(), 0);
});
