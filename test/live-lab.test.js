'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { SignalEngine, ruleConditions } = require('../src/engine/signals');
const { aggregate } = require('../src/engine/candles');
const { replaySession } = require('../src/engine/replay');
const { displayStatus } = require('../src/engine/block-view');
const { FlowHistory } = require('../src/engine/flow-history');
const lab = require('../src/service/lab');
const labReplay = require('../src/service/lab-replay');

// a Monday with NSE open, and the Thursday session before it
const OPEN_NOW = Date.parse('2026-12-28T11:00:00+05:30');
const PAST_DAY = '2026-12-24';

/** 1-minute candles from 09:15: quiet, one down candle, a sharp rise, then drift. */
function minutes(day, count) {
  const start = Date.parse(`${day}T09:15:00+05:30`) / 1000;
  const out = [];
  let price = 100;
  for (let i = 0; i < count; i++) {
    const bucket = Math.floor(i / 3);
    const move = bucket === 9 ? -0.15 : bucket === 10 || bucket === 11 ? 0.9 : i % 2 ? 0.05 : -0.04;
    const open = price;
    price = Number((price + move).toFixed(2));
    out.push([start + i * 60, open, Math.max(open, price) + 0.05, Math.min(open, price) - 0.05, price, 1000 + i]);
  }
  return out;
}

function makeService(t, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-lab-'));
  const svc = new TredyeFlowService({
    dryRun: true,
    dbPath: path.join(tmp, 'flow.db'),
    envPath: path.join(tmp, 'none.env'),
    marketProvider: 'upstox',
    upstox: { tokenFile: path.join(tmp, 'up.json'), instrumentsFile: path.join(tmp, 'ins.json') },
    ...options,
  });
  t.after(() => {
    svc.store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return svc;
}

/** A service that believes it has a live broker, with every broker request counted. */
function liveService(t, symbols = ['RELIANCE', 'TCS']) {
  const svc = makeService(t);
  const up = svc.upstox;
  const calls = { quotes: 0, session: 0, socket: 0 };
  const broker = { connected: true };
  up.isConnected = () => broker.connected;
  up.fetchQuotes = async () => (calls.quotes++, {});
  up.startWebSocket = async () => (calls.socket++, true);
  up.fetchSessionCandles = async (_sym, day) => (calls.session++, minutes(day, 90).map(c => ({ ts: c[0] * 1000, o: c[1], h: c[2], l: c[3], c: c[4], v: c[5] })));
  svc.state.sourceMode = 'UPSTOX_LIVE';
  svc.state.universeSource = 'BROKER';
  for (const symbol of symbols) {
    svc.state.stocksBySymbol.set(symbol, { symbol, name: `${symbol} LTD`, sector: 'X', ltp: 101.5, prev: 100, chg_pct: 1.5, vwap: 101, vwap_src: 'LIVE_QUOTE', rxAt: OPEN_NOW - 2000 });
    svc.livePaths.seed(symbol, minutes('2026-12-28', 105), OPEN_NOW);
  }
  return { svc, calls, broker };
}

test('candles aggregate from 09:15, skip gap fills and never invent finer candles', () => {
  const one = minutes(PAST_DAY, 7);
  const gap = [one[6][0] + 60, one[6][4], one[6][4], one[6][4], one[6][4], 0];
  const three = aggregate([...one, gap], 1, 3);
  assert.strictEqual(three.length, 3);
  assert.deepStrictEqual(three[0].slice(0, 2), [one[0][0], one[0][1]]);
  assert.strictEqual(three[0][4], one[2][4]);
  assert.strictEqual(three[0][5], one[0][5] + one[1][5] + one[2][5]);
  assert.strictEqual(three[2][4], one[6][4]);
  assert.strictEqual(aggregate(three, 3, 5), null);
  assert.strictEqual(aggregate(three, 3, 1), null);
});

test('replay frames use only candles that had closed: cutting the session short changes nothing earlier', () => {
  const session = minutes(PAST_DAY, 120);
  const full = replaySession(session, 1);
  assert.ok(full.frames.some(f => f.blocks.length), 'the fixture forms a block');
  for (const bars of [20, 33, 36, 39, 60]) {
    const part = replaySession(session.slice(0, bars * 3), 1);
    assert.deepStrictEqual(part.frames, full.frames.slice(0, bars));
    assert.deepStrictEqual(part.events.map(e => [e.at, e.type, e.formedAt]), full.events.filter(e => e.at <= part.frames.at(-1).at).map(e => [e.at, e.type, e.formedAt]));
  }
});

test('block statuses add APPROACHING and INVALIDATED without changing the engine', () => {
  assert.strictEqual(displayStatus({ status: 'UNTESTED', distPct: 0.3 }, 0.5), 'APPROACHING');
  assert.strictEqual(displayStatus({ status: 'RETESTED_HELD', distPct: 0.3 }, 0.5), 'APPROACHING');
  assert.strictEqual(displayStatus({ status: 'UNTESTED', distPct: 0.8 }, 0.5), 'UNTESTED');
  assert.strictEqual(displayStatus({ status: 'IN_ZONE', distPct: 0 }, 0.5), 'IN_ZONE');
  assert.strictEqual(displayStatus({ status: 'MITIGATED', distPct: 1, invalidated: true }, 0.5), 'INVALIDATED');
});

test('the explanation agrees with what the alert engine actually fires', () => {
  const config = { minAgree: 4, confirmPolls: 2, obProximityPct: 0.5, cooldownMinutes: 20 };
  for (const agree of [3, 4]) {
    for (const status of ['IN_ZONE', 'UNTESTED', 'RETESTED_HELD', 'MITIGATED', null]) {
      for (const distPct of [0, 0.3, 0.9]) {
        const engine = new SignalEngine();
        const flow = { side: 'BULL', agree, n: 5, strengthScore: 70, rupeeFlowCr: 1, rank: 1 };
        const primaryOB = status && { status, distPct, bull: true, top: 101, bot: 100, str: 2, timeIST: '10:00' };
        const obInfo = { primaryOB, referencePlan: primaryOB && { zoneText: '100-101', invalidation: 99, target1: 103, target2: 105 } };
        const cycle = { candidates: [{ stock: { symbol: 'A', ltp: 101, chg_pct: 1, buy_pct: 60 }, flow, obInfo }], bySymbol: { A: flow } };
        for (let poll = 1; poll <= 2; poll++) {
          const before = engine.explain('A', { flow, obInfo, config, candidate: true, nowMs: poll * 1000 });
          const fired = engine.evaluatePoll(cycle, config, poll * 1000).map(a => a.type);
          for (const type of ['IN_ZONE', 'APPROACHING_OB']) {
            const rule = before.rules.find(r => r.type === type);
            assert.strictEqual(fired.includes(type), rule.qualifies && !rule.coolingDown, `${type} agree=${agree} ${status} ${distPct} poll ${poll}`);
          }
          // the streak counts the poll being evaluated, so this rule is compared after it
          const strong = ruleConditions('NEW_STRONG_FLOW', { flow, primaryOB, streakCount: engine.streakBySymbol.get('A').count, config }).every(c => c.met);
          if (fired.includes('NEW_STRONG_FLOW')) assert.ok(strong);
          else if (!fired.includes('IN_ZONE') && poll === 2 && !engine.isCoolingDown('A', 'NEW_STRONG_FLOW', 20, 2000)) assert.ok(!strong);
        }
      }
    }
  }
  const outside = new SignalEngine().explain('A', { flow: { side: 'BULL', agree: 5, n: 5 }, config, candidate: false });
  assert.ok(outside.rules.every(r => !r.qualifies));
});

test('flow history keeps one sample a minute, is capped, and drops yesterday', () => {
  const h = new FlowHistory({ maxMinutes: 3 });
  for (let i = 0; i < 5; i++) h.record('A', OPEN_NOW + i * 60000, { buy: i });
  h.record('A', OPEN_NOW + 4 * 60000 + 1000, { buy: 99 });
  assert.deepStrictEqual(h.get('A', OPEN_NOW).map(r => r[1]), [2, 3, 99]);
  h.record('B', OPEN_NOW + 86400000, { buy: 1 });
  assert.deepStrictEqual(h.get('A', OPEN_NOW + 86400000), []);
});

test('LIVE only with a connected broker, an open market and recent data', t => {
  const { svc, broker, calls } = liveService(t);
  assert.strictEqual(lab.labMode(svc, OPEN_NOW).mode, 'LIVE');
  svc.simulated = true;
  assert.strictEqual(lab.labMode(svc, OPEN_NOW).mode, 'DEMO', 'the benchmark feed is never live');
  svc.simulated = false;
  svc.state.stocksBySymbol.get('TCS').rxAt = OPEN_NOW - 30000;
  let rows = lab.snapshot(svc, ['RELIANCE', 'TCS', 'NOPE'], OPEN_NOW).rows;
  assert.deepStrictEqual(rows.map(r => r.state), ['LIVE', 'DELAYED', 'UNKNOWN']);
  svc.state.stocksBySymbol.get('TCS').rxAt = OPEN_NOW - 200000;
  rows = lab.snapshot(svc, ['TCS'], OPEN_NOW).rows;
  assert.deepStrictEqual([rows[0].state, rows[0].current], ['STALE', false]);

  assert.strictEqual(lab.labMode(svc, OPEN_NOW + 5 * 60000).reason, 'NO_RECENT_DATA');
  assert.strictEqual(lab.labMode(svc, Date.parse('2026-12-27T11:00:00+05:30')).reason, 'MARKET_CLOSED');
  broker.connected = false;
  const off = lab.snapshot(svc, ['RELIANCE'], OPEN_NOW);
  assert.deepStrictEqual([off.mode.reason, off.rows[0].state, off.rows[0].current], ['BROKER_DISCONNECTED', 'OFFLINE', false]);
  broker.connected = true;
  svc.state.universeSource = 'SAMPLE';
  assert.strictEqual(lab.labMode(svc, OPEN_NOW).mode, 'DEMO', 'sample stocks are never live, whatever the broker says');
  assert.deepStrictEqual(calls, { quotes: 0, session: 0, socket: 0 });
});

test('the stock view is built from the live tape, asks the broker for nothing and marks the forming candle', t => {
  const { svc, calls } = liveService(t);
  const d = lab.stockDetail(svc, 'RELIANCE', { tf: 3, now: OPEN_NOW - 30000 });
  assert.strictEqual(d.candleBase, 1);
  assert.strictEqual(d.forming, d.candles.at(-1)[0]);
  assert.strictEqual(d.quote.vwapFrom, 'broker average traded price');
  assert.strictEqual(d.quote.buildup, null, 'no futures OI, no build-up');
  assert.ok(d.blocks.length > 0);
  assert.strictEqual(d.orderFlow.aggressor, null);
  const later = lab.stockDetail(svc, 'RELIANCE', { tf: 1, since: d.candles.at(-1)[0], now: OPEN_NOW });
  assert.ok(later.candles.length < 5);
  assert.deepStrictEqual(lab.stockDetail(svc, 'RELIANCE', { tf: 15, now: OPEN_NOW }).blocks, d.blocks, 'zones do not depend on the chart timeframe');
  assert.strictEqual(lab.stockDetail(svc, 'NOPE'), null);
  assert.deepStrictEqual(calls, { quotes: 0, session: 0, socket: 0 });
});

test('broker ticks give each stock a data time, day OHLC and a flow sample', t => {
  const { svc } = liveService(t);
  const before = Date.now();
  svc.mergeUpstoxTicks({ RELIANCE: { ltp: 102, open: 100.5, high: 103, low: 99 } });
  const s = svc.state.stocksBySymbol.get('RELIANCE');
  assert.ok(s.rxAt >= before);
  assert.deepStrictEqual([s.dayOpen, s.dayHigh, s.dayLow], [100.5, 103, 99]);
  assert.strictEqual(svc.flowHistory.get('RELIANCE', s.rxAt).length, 1);
});

test('an alert keeps what it was raised on', async t => {
  const svc = makeService(t, { demo: true });
  await svc.runPollCycle({ forceDemo: true });
  const alerts = svc.store.listLabAlerts();
  assert.ok(alerts.length > 0, 'the demo poll raises alerts');
  for (const a of alerts) {
    assert.ok(a.context.conditions.length, a.type);
    assert.strictEqual(a.context.feed.mode, 'DEMO');
  }
  const one = alerts[0].symbol;
  assert.ok(svc.store.listLabAlerts({ symbols: [one] }).every(a => a.symbol === one));
  assert.ok(svc.store.listLabAlerts({ side: 'BEAR' }).every(a => a.side === 'BEAR'));
  assert.deepStrictEqual(svc.store.listLabAlerts({ excludeDemo: true }), [], 'demo alerts are hidden outside demo mode');
});

test('replay is separate: it changes no live state, caches its one request and refuses unfinished days', async t => {
  const { svc, calls } = liveService(t);
  const snapshotOf = () => JSON.stringify([[...svc.state.stocksBySymbol.entries()], svc.livePaths.toJSON(OPEN_NOW), svc.store.listAlerts(50, true)]);
  const before = snapshotOf();
  const out = await labReplay.replay(svc, 'RELIANCE', PAST_DAY, OPEN_NOW);
  await labReplay.replay(svc, 'RELIANCE', PAST_DAY, OPEN_NOW);
  assert.strictEqual(out.mode, 'REPLAY');
  assert.strictEqual(out.frames.length, 30);
  assert.strictEqual(calls.session, 1);
  assert.strictEqual(snapshotOf(), before);
  for (const day of ['2026-12-28', '2026-12-25', '2026-12-27', '../etc', 'SAMPLE']) {
    await assert.rejects(labReplay.replay(svc, 'RELIANCE', day, OPEN_NOW), { status: 400 }, day);
  }
  await assert.rejects(labReplay.replay(svc, 'NOPE', PAST_DAY, OPEN_NOW), { status: 404 });
  assert.strictEqual(labReplay.pastSessions(OPEN_NOW, 2)[0], PAST_DAY);
});

test('the page and its API work over HTTP in demo mode and are labelled DEMO', async t => {
  const svc = makeService(t, { demo: true });
  await svc.runPollCycle({ forceDemo: true });
  const config = JSON.stringify(svc.config);
  const { server } = createDashboardServer(svc);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = async url => {
    const res = await fetch(base + url);
    return { status: res.status, body: await res.json() };
  };

  for (const file of ['/live', '/live.js', '/live-chart.js', '/live.css']) assert.strictEqual((await fetch(base + file)).status, 200, file);
  const uni = (await json('/api/lab/universe')).body;
  assert.strictEqual(uni.mode.mode, 'DEMO');
  const sym = uni.stocks[0].s;
  const snap = (await json(`/api/lab/snapshot?symbols=${sym},<bad>,${sym}`)).body;
  assert.deepStrictEqual(snap.rows.map(r => [r.symbol, r.state, r.current]), [[sym, 'DEMO', false]]);
  const detail = (await json(`/api/lab/stock/${sym}?tf=3`)).body;
  assert.ok(detail.candles.length >= 8);
  assert.strictEqual((await json(`/api/lab/stock/${sym}?tf=5`)).body.candles, null, '5m cannot be made from 3m sample data');
  assert.strictEqual((await json('/api/lab/stock/NOPE')).status, 404);
  assert.ok((await json(`/api/lab/alerts?symbols=${sym}`)).body.alerts);
  assert.deepStrictEqual((await json('/api/lab/replay/sessions')).body.sessions, ['SAMPLE']);
  assert.strictEqual((await json(`/api/lab/replay?symbol=${sym}&day=SAMPLE`)).body.mode, 'REPLAY');
  assert.strictEqual((await json(`/api/lab/replay?symbol=${sym}&day=${PAST_DAY}`)).status, 400);
  assert.strictEqual(JSON.stringify(svc.config), config, 'monitoring changes no alert setting');
});
