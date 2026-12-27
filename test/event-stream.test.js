'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createDashboardServer } = require('../src/server/server');
const { diffState, applyPatch, statusView } = require('../src/server/state-delta');
const { TredyeFlowService } = require('../src/service/flow-service');

const copy = v => JSON.parse(JSON.stringify(v));
const stock = (symbol, ltp, extra = {}) => ({ symbol, ltp, allOBs: [{ top: 2, bot: 1 }], ...extra });
const state = () => ({
  sourceMode: 'UPSTOX_LIVE',
  lastPollAt: 1,
  lastError: null,
  broker: { provider: 'upstox', connected: true, wsConnected: true, lastTickAt: 5, tokenExpired: false, user: { email: 'x' } },
  universe: [stock('A', 1), stock('B', 2, { gone: true })],
  topBull: [stock('A', 1)],
  topBear: [],
  alerts: [{ id: 1 }],
});

/** Reads an event stream into `events`. */
async function connect(t, port, query = '') {
  const events = [];
  let buffer = '';
  const req = http.get({ host: '127.0.0.1', port, path: `/api/events${query}` });
  const res = await new Promise((resolve, reject) => req.once('response', resolve).once('error', reject));
  res.setEncoding('utf8');
  res.on('data', chunk => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n\n')) >= 0) {
      const [event, data] = buffer.slice(0, at).split('\n');
      events.push({ event: event.slice(7), data: JSON.parse(data.slice(6)), bytes: Buffer.byteLength(data) });
      buffer = buffer.slice(at + 2);
    }
  });
  t.after(() => req.destroy());
  events.next = async n => {
    const end = Date.now() + 2000;
    while (events.length < n && Date.now() < end) await new Promise(r => setTimeout(r, 5));
    assert.ok(events.length >= n, `expected ${n} events, got ${events.length}`);
    return events[n - 1];
  };
  return events;
}

async function serve(t, controller) {
  const dash = createDashboardServer(controller);
  await new Promise(r => dash.server.listen(0, '127.0.0.1', r));
  t.after(() => {
    dash.server.close();
    dash.server.closeAllConnections();
  });
  return { ...dash, port: dash.server.address().port };
}

test('a patch turns the previous state into the next one and carries only what changed', () => {
  const before = state();
  const first = diffState(null, before);
  assert.deepEqual(applyPatch({}, first.patch), copy(before));
  assert.equal(diffState(first.base, state()).patch, null);

  const after = state();
  after.lastPollAt = 2;
  delete after.lastError;
  delete after.universe[1].gone;
  after.universe = [after.universe[1], stock('C', 3)]; // A left, C joined, order changed
  after.topBull[0].ltp = 1.5;
  const { patch } = diffState(first.base, after);
  assert.deepEqual(applyPatch(copy(before), copy(patch)), copy(after));
  assert.deepEqual(patch.set, { lastPollAt: 2 });
  assert.deepEqual(patch.unset, ['lastError']);
  assert.deepEqual(patch.lists.topBull, { items: { A: { set: { ltp: 1.5 }, unset: [] } } });
  assert.deepEqual(patch.lists.universe.items.B, { set: {}, unset: ['gone'] });
});

test('an object changed in place after a broadcast is still seen as changed', () => {
  const s = state();
  const { base } = diffState(null, s);
  s.universe[0].allOBs[0].top = 9;
  assert.deepEqual(diffState(base, s).patch.lists.universe.items.A.set, { allOBs: [{ top: 9, bot: 1 }] });
});

test('the default stream is unchanged, and the status view carries no account details', async t => {
  let current = state();
  const { port, broadcast } = await serve(t, { getPublicState: () => current });
  const full = await connect(t, port);
  const status = await connect(t, port, '?view=status');
  assert.deepEqual((await full.next(1)).data, copy(current));
  assert.deepEqual((await status.next(1)).data, copy(statusView(current)));
  assert.equal(status[0].data.broker.user, undefined);

  current = { ...state(), lastPollAt: 2 };
  broadcast('upstox_tick', { symbols: ['A'] });
  broadcast('alert', { id: 2 });
  broadcast('state', current);
  await full.next(4);
  await status.next(3);
  assert.deepEqual(full.map(e => e.event), ['state', 'upstox_tick', 'alert', 'state']);
  assert.deepEqual(status.map(e => e.event), ['state', 'alert', 'state']);
  assert.equal(status[2].data.lastPollAt, 2);
});

test('delta clients that join at different times converge on the same state', async t => {
  let current = state();
  const { port, broadcast } = await serve(t, { getPublicState: () => current });
  const early = await connect(t, port, '?v=2');
  let held = (await early.next(1)).data;

  // the state has moved on since the last broadcast when the second client connects
  current = state();
  current.universe[0].ltp = 4;
  const late = await connect(t, port, '?v=2');
  const lateSnapshot = (await late.next(1)).data;
  let patch = (await early.next(2)).data;
  assert.equal(patch.seq, held.seq + 1);
  assert.equal(lateSnapshot.seq, patch.seq);
  const earlyState = applyPatch(held.state, patch);
  assert.deepEqual(earlyState, lateSnapshot.state);

  current = state();
  current.universe[0].ltp = 5;
  broadcast('state', current);
  broadcast('state', current); // nothing new: nothing sent
  broadcast('alert', { id: 3 });
  patch = (await early.next(3)).data;
  assert.deepEqual((await late.next(2)).data, patch);
  assert.equal(patch.seq, lateSnapshot.seq + 1);
  assert.deepEqual(applyPatch(earlyState, patch), copy(current));
  await early.next(4);
  assert.deepEqual(early.map(e => e.event), ['snapshot', 'patch', 'patch', 'alert']);
});

test('on real dashboard state, patches rebuild it exactly and are far smaller than full events', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-sse-'));
  const service = new TredyeFlowService({ demo: true, dbPath: path.join(dir, 's.db') });
  t.after(() => {
    service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await service.runPollCycle({ forceDemo: true });
  const { port, broadcast } = await serve(t, service);
  const delta = await connect(t, port, '?v=2');
  const full = await connect(t, port);
  const held = (await delta.next(1)).data.state;

  const one = service.state.stocksBySymbol.values().next().value;
  one.ltp += 1;
  service.recomputeFromCurrentStocks();
  broadcast('state', service.getPublicState());
  const patch = await delta.next(2);
  await full.next(2);
  assert.deepEqual(applyPatch(held, patch.data), full[1].data);
  assert.ok(patch.bytes < full[1].bytes / 5, `${patch.bytes} of ${full[1].bytes}`);
});
