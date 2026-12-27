'use strict';

/**
 * Past sessions for the replay tab. Everything is loaded into local variables: nothing here writes
 * to the service's state, live tape or alerts, so history can never mix into the live view.
 */

const fs = require('node:fs');
const path = require('node:path');
const { getMarketStatus } = require('../market/hours');
const { LivePathTracker, sessionDay, sessionLive } = require('../engine/live-path');
const { toCandleTuple } = require('../engine/orderblocks');
const { replaySession } = require('../engine/replay');
const { isDemo } = require('./lab');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CACHE_MAX = 40;
const caches = new WeakMap(); // service -> Map("symbol:day" -> candles)

const fail = (status, message) => Object.assign(new Error(message), { status });

/** The last `n` trading days whose session has finished, newest first. */
function pastSessions(now = Date.now(), n = 20) {
  const out = [];
  const latest = sessionDay(now);
  let ms = Date.parse(`${latest}T12:00:00+05:30`);
  if (sessionLive(now)) ms -= 86400000;
  for (let i = 0; i < 60 && out.length < n; i++, ms -= 86400000) {
    const st = getMarketStatus(new Date(ms));
    if (st.isTradingDay) out.push(st.ist.dateStr);
  }
  return out;
}

async function loadCandles(svc, symbol, day, now) {
  let cache = caches.get(svc);
  if (!cache) caches.set(svc, (cache = new Map()));
  const key = `${symbol}:${day}`;
  if (cache.has(key)) return cache.get(key);

  let result = null;
  // the tape the app saved that day, if it was running (no broker request)
  const file = path.join(svc.livePathsDir, `${day}.json`);
  if (fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.symbols?.[symbol]) {
        const tape = new LivePathTracker({ intervalMin: saved.iv || 1 });
        const at = Date.parse(`${day}T16:00:00+05:30`);
        tape.restore({ ...saved, symbols: { [symbol]: saved.symbols[symbol] } }, at);
        const candles = tape.candles(symbol, at);
        if (candles.length) result = { candles: candles.map(c => c.slice(0, 6)), base: saved.iv || 1, source: 'tape saved by this app' };
      }
    } catch {
      // unreadable file: ask the broker
    }
  }
  const broker = svc.getBrokerClient();
  if (broker.isConnected()) {
    const fetched = await broker.fetchSessionCandles(symbol, day, 'minutes', 1);
    // the broker's candles are complete; the saved tape only covers the time the app ran
    if (fetched?.length) result = { candles: fetched.map(toCandleTuple), base: 1, source: 'broker historical candles' };
  }
  if (result) {
    cache.set(key, result);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  return result;
}

function sampleCandles(svc, symbol) {
  const d = svc.state.detailBySymbol.get(symbol);
  const candles = (d?.candles || []).map(toCandleTuple).filter(Boolean);
  return candles.length ? { candles, base: d.candle_min || 3, source: 'sample fixture (not a real session)' } : null;
}

function sessions(svc, now = Date.now()) {
  return isDemo(svc) ? ['SAMPLE'] : pastSessions(now);
}

async function replay(svc, symbol, day, now = Date.now()) {
  if (!svc.state.stocksBySymbol.has(symbol)) throw fail(404, `Stock ${symbol} is not in the current list`);
  const demo = isDemo(svc);
  if (demo ? day !== 'SAMPLE' : !DAY_RE.test(day) || !pastSessions(now, 250).includes(day)) {
    throw fail(400, demo ? 'Demo mode only replays the sample session' : 'Pick a finished trading day');
  }
  const data = demo ? sampleCandles(svc, symbol) : await loadCandles(svc, symbol, day, now);
  if (!data) throw fail(404, svc.getBrokerClient().isConnected() ? `No candles for ${symbol} on ${day}` : 'No saved candles for that day: connect a broker to fetch them');

  const { frames, events, zoneMin } = replaySession(data.candles, data.base, { proximityPct: svc.config.obProximityPct ?? 0.5 });
  let alerts = [];
  let flow = [];
  if (!demo) {
    const from = Date.parse(`${day}T00:00:00+05:30`);
    alerts = svc.store.listLabAlerts({ symbols: [symbol], from, to: from + 86400000 }).filter(a => /LIVE/.test(a.source_mode || ''));
    flow = svc.store.listFlowSnapshots(day, symbol);
  }
  return { mode: 'REPLAY', symbol, day, source: data.source, base: data.base, candles: data.candles, zoneMin, frames, events, alerts, flow };
}

module.exports = { replay, sessions, pastSessions };
