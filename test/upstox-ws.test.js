'use strict';

// Live-feed lifecycle against local mock servers: stalls, drops, dead connections and bad data.
// (One socket per user and backoff on refusals are covered in upstox-feed.test.js.)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { UpstoxClient } = require('../src/upstox/client');

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (cond, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await wait(10);
  return cond();
};

async function feedServer(t) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => wss.once('listening', r));
  const srv = { url: `ws://127.0.0.1:${wss.address().port}/feed`, sockets: [], subscriptions: [] };
  wss.on('connection', sock => {
    srv.sockets.push(sock);
    sock.on('message', m => srv.subscriptions.push(JSON.parse(m.toString())));
  });
  t.after(() => {
    for (const c of wss.clients) c.terminate();
    return new Promise(r => wss.close(r));
  });
  return srv;
}

function makeClient(t, url, options = {}, { stubAuthorize = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-ws-'));
  const up = new UpstoxClient({ tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json'), ...options });
  up.isConnected = () => true;
  up.accessToken = 'test-token';
  up.ensureInstruments = async () => {};
  up.getInstrumentKey = sym => `NSE_EQ|${sym}`;
  up.activeFutures = () => [];
  up.symbolByInstrumentKey.set('NSE_EQ|X', 'X');
  if (stubAuthorize) up.apiRequest = async () => ({ data: { authorized_redirect_uri: url } });
  t.after(() => {
    up.stopWebSocket();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return up;
}

test('a handshake that is never answered times out and is retried', async t => {
  const held = new Set();
  const silent = net.createServer(s => held.add(s));
  await new Promise(r => silent.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of held) s.destroy();
    silent.close();
  });
  const up = makeClient(t, `ws://127.0.0.1:${silent.address().port}/feed`, { wsHandshakeTimeoutMs: 150 });
  await up.startWebSocket(['X'], () => {});
  assert.ok(await until(() => up.getStatus().wsRetryAt));
  assert.match(up.getStatus().wsError, /handshake has timed out/);
  assert.equal(up.wsConnected, false);
});

test('a stalled authorize request cannot wedge the feed, even with no REST limit configured', async t => {
  const realFetch = globalThis.fetch;
  // never answers, but honours the abort signal; without one it would hang for ever
  globalThis.fetch = (_url, opts) =>
    new Promise((_resolve, reject) => {
      const hold = setTimeout(() => {}, 10000);
      opts.signal?.addEventListener('abort', () => {
        clearTimeout(hold);
        reject(opts.signal.reason);
      });
      t.after(() => clearTimeout(hold));
    });
  t.after(() => (globalThis.fetch = realFetch));
  const up = makeClient(t, '', { wsAuthorizeTimeoutMs: 150 }, { stubAuthorize: false });
  assert.equal(up.requestTimeoutMs, 0);
  await up.startWebSocket(['X'], () => {});
  assert.equal(up.wsConnecting, null, 'the attempt finished, so the next one can start');
  assert.match(up.getStatus().wsError, /timed out/);
  assert.ok(up.wsReconnectTimer);
});

test('a dropped connection reconnects on its own and subscribes again', async t => {
  const srv = await feedServer(t);
  const up = makeClient(t, srv.url);
  await up.startWebSocket(['X'], () => {});
  assert.ok(await until(() => srv.subscriptions.length === 1));
  srv.sockets[0].terminate();
  assert.ok(await until(() => srv.subscriptions.length === 2, 8000), 'resubscribed after the retry delay');
  assert.deepEqual(srv.subscriptions[1].data, { mode: 'full', instrumentKeys: ['NSE_EQ|X'] });
  assert.equal(up.wsConnected, true);
});

test('a feed that opens and drops at once is retried less and less often', async t => {
  const srv = await feedServer(t);
  const up = makeClient(t, srv.url);
  up.wsWantedKeys = ['NSE_EQ|X'];
  const delays = [];
  for (let i = 0; i < 4; i++) {
    await up.connectWebSocketInternal();
    assert.ok(await until(() => up.wsConnected));
    const droppedAt = Date.now();
    srv.sockets.at(-1).terminate();
    assert.ok(await until(() => up.wsRetryAt));
    delays.push(up.wsRetryAt - droppedAt);
  }
  assert.ok(delays[1] > delays[0] && delays[2] > delays[1] && delays[3] > delays[2], String(delays));

  // after a connection that lasted, the first drop is retried quickly again
  up.wsStableMs = 0;
  await up.connectWebSocketInternal();
  assert.ok(await until(() => up.wsConnected));
  const droppedAt = Date.now();
  srv.sockets.at(-1).terminate();
  assert.ok(await until(() => up.wsRetryAt));
  assert.ok(up.wsRetryAt - droppedAt < delays[1], `${up.wsRetryAt - droppedAt}`);
});

test('a connection that stops answering is dropped and retried; a quiet healthy one is kept', async t => {
  const srv = await feedServer(t);
  const up = makeClient(t, srv.url, { wsHeartbeatMs: 100 });
  await up.startWebSocket(['X'], () => {});
  assert.ok(await until(() => up.wsConnected && srv.sockets.length === 1));
  await wait(450);
  assert.equal(up.wsConnected, true, 'pongs keep an idle socket alive');
  srv.sockets[0]._socket.pause(); // half-open: nothing is read, so no pong comes back
  assert.ok(await until(() => !up.wsConnected));
  assert.equal(up.getStatus().wsError, 'Upstox live feed stopped answering');
  assert.ok(up.wsReconnectTimer);
});

test('ticks are decoded; a malformed frame or a failing handler does not take the feed down', async t => {
  const srv = await feedServer(t);
  const up = makeClient(t, srv.url);
  const seen = [];
  let fail = true;
  await up.startWebSocket(['X'], ticks => {
    if (fail) throw new Error('boom');
    seen.push(ticks.X);
  });
  assert.ok(await until(() => up.wsConnected && srv.sockets.length === 1));
  const Feed = await up.loadProto();
  const frame = ltp => Feed.encode(Feed.fromObject({ feeds: { 'NSE_EQ|X': { ltpc: { ltp, cp: 100, ltt: 1798000000000 } } } })).finish();
  t.mock.method(console, 'error', () => {});

  srv.sockets[0].send(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  assert.ok(await until(() => up.getStatus().wsBadFrames === 1));
  srv.sockets[0].send(frame(101));
  assert.ok(await until(() => up.lastError === 'Tick handler failed: boom'));
  fail = false;
  srv.sockets[0].send(frame(102));
  assert.ok(await until(() => seen.length === 1));
  assert.equal(seen[0].ltp, 102);
  assert.equal(seen[0].chg_pct, 2);
  assert.equal(up.wsConnected, true);
  assert.equal(up.getStatus().wsBadFrames, 1);
});

test('an attempt that fails after a new token took over schedules no extra retry', async t => {
  const up = makeClient(t, '');
  let fail;
  up.apiRequest = () => new Promise((_r, reject) => (fail = reject));
  up.wsWantedKeys = ['NSE_EQ|X'];
  const pending = up.connectWebSocketInternal();
  assert.ok(await until(() => fail));
  up.resetFeedForNewToken();
  fail(new Error('old token rejected'));
  await pending;
  assert.equal(up.wsReconnectTimer, null);
  assert.equal(up.wsError ?? null, null);
});
