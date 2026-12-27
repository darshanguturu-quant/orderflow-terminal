'use strict';

/**
 * Showcase data (`npm run showcase`): every F&O stock with a generated session, so the terminal can
 * be demonstrated without a broker. All prices and volumes are MADE UP; the page labels them SAMPLE.
 * Seeded, so the same session day always draws the same picture.
 */

const FNO = require('../market/fno-sectors.json');
const { sessionDay, sessionLive } = require('../engine/live-path');

const SHARDS = 8;
const r2 = n => Number(n.toFixed(2));

function seeded(seed) {
  let s = seed % 2147483647 || 1;
  return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
}

/** One stock's 1-minute candles: a trend to `chg` percent, with a few sharp pushes off small pullbacks. */
function minuteCandles(rand, prev, chg, minutes, openSec) {
  const dir = chg >= 0 ? 1 : -1;
  const pushes = [0.12, 0.45, 0.72].map(at => Math.floor(minutes * (at + rand() * 0.1)));
  const liquidity = 2000 + rand() * 30000;
  let price = prev * (1 + (chg / 100) * 0.15);
  const out = [];
  for (let i = 0; i < minutes; i++) {
    const target = prev * (1 + (chg / 100) * (0.15 + 0.85 * ((i + 1) / minutes)));
    const open = price;
    const push = pushes.find(p => i >= p - 4 && i < p + 8);
    let move = (target - price) * 0.03 + price * (rand() - 0.5) * 0.0022;
    let busy = 1;
    if (push !== undefined) {
      const pullback = i < push;
      move += price * dir * (pullback ? -0.0007 : 0.0016);
      busy = pullback ? 1.6 : 3.2;
    }
    price = open + move;
    if (i === minutes - 1) price = prev * (1 + chg / 100);
    const wick = price * 0.0006;
    const u = 1 + 1.4 * Math.pow(Math.abs(i / minutes - 0.5) * 2, 3); // busier at the open and close
    out.push([
      openSec + i * 60,
      r2(open),
      r2(Math.max(open, price) + rand() * wick),
      r2(Math.min(open, price) - rand() * wick),
      r2(price),
      Math.round(liquidity * busy * u * (0.4 + rand() * 1.2)),
    ]);
  }
  return out;
}

/** Volume by price, split into buys and sells by each candle's direction. */
function profile(candles, lo, hi, bins = 48) {
  const b = new Array(bins).fill(0);
  const s = new Array(bins).fill(0);
  const step = (hi - lo) / bins || 1;
  for (const [, o, h, l, c, v] of candles) {
    const i = Math.max(0, Math.min(bins - 1, Math.floor(((h + l + c) / 3 - lo) / step)));
    const buyShare = c >= o ? 0.66 : 0.34;
    b[i] += Math.round(v * buyShare);
    s[i] += Math.round(v * (1 - buyShare));
  }
  return { lo, hi, b, s, since: candles[0][0] * 1000, coveragePct: 100 };
}

function createShowcaseDataset(nowMs = Date.now()) {
  const day = sessionDay(nowMs);
  const openMs = Date.parse(`${day}T09:15:00+05:30`);
  const minutes = sessionLive(nowMs) ? Math.min(375, Math.max(20, Math.floor((nowMs - openMs) / 60000))) : 375;
  const rand = seeded(Number(day.replace(/-/g, '')));
  const symbols = Object.keys(FNO).sort();
  const sectorBias = new Map();
  const stocks = [];
  const shards = {};
  const minute = new Map();
  const aggr = new Map();
  for (let i = 0; i < SHARDS; i++) shards[i] = { candle_min: 3, stocks: [] };

  symbols.forEach((symbol, index) => {
    const { name, sector } = FNO[symbol];
    if (!sectorBias.has(sector)) sectorBias.set(sector, (rand() - 0.55) * 2.4);
    // mostly small moves, a few large ones
    const chg = r2(Math.max(-6.5, Math.min(6.5, sectorBias.get(sector) + (rand() - 0.5) * 3 * (1 + 2.5 * rand() ** 4))) || 0.05);
    const prev = r2(80 + rand() ** 2 * 6000);
    const candles = minuteCandles(rand, prev, chg, minutes, openMs / 1000);
    const ltp = candles[candles.length - 1][4];
    const tv = candles.reduce((sum, c) => sum + c[5], 0);
    const vwap = r2(candles.reduce((sum, c) => sum + ((c[2] + c[3] + c[4]) / 3) * c[5], 0) / tv);
    const lo = Math.min(...candles.map(c => c[3]));
    const hi = Math.max(...candles.map(c => c[2]));
    const prof = profile(candles, lo, hi);
    const totals = prof.b.map((v, i) => v + prof.s[i]);
    const poc = r2(lo + (totals.indexOf(Math.max(...totals)) + 0.5) * ((hi - lo) / totals.length));
    const bull = chg >= 0;
    const buyPct = r2(50 + (bull ? 1 : -1) * (4 + rand() * 18));
    const imb = r2((bull ? 1 : -1) * (5 + rand() * 35));
    const tick = Math.max(0.05, r2(ltp * 0.0002));
    const book = 2000 + Math.round(rand() * 20000);
    const futPrev = 500000 + Math.round(rand() * 5000000);
    const oiChg = r2((rand() - 0.3) * 9);
    const stock = {
      symbol,
      name,
      sector,
      sh: index % SHARDS,
      ltp,
      prev,
      chg_pct: chg,
      volume: tv,
      tv,
      vwap,
      poc,
      val: r2(lo + (hi - lo) * 0.3),
      vah: r2(lo + (hi - lo) * 0.7),
      buy_pct: buyPct,
      cvd: Math.round(tv * ((buyPct - 50) / 50)),
      imb,
      doi: oiChg,
      futOi: Math.round(futPrev * (1 + oiChg / 100)),
      futPrevOi: futPrev,
      buildup: oiChg >= 0 ? (bull ? 'LONG BUILD-UP' : 'SHORT BUILD-UP') : bull ? 'SHORT COVERING' : 'LONG UNWINDING',
      depth: {
        tbq: Math.round(book * 20 * (1 + imb / 100)),
        tsq: Math.round(book * 20 * (1 - imb / 100)),
        imb,
        bids: [1, 2, 3, 4, 5].map(n => [r2(ltp - n * tick), Math.round(book * (0.3 + rand()))]),
        asks: [1, 2, 3, 4, 5].map(n => [r2(ltp + n * tick), Math.round(book * (0.3 + rand()))]),
      },
      levels: [
        { label: 'S1', price: r2(ltp * 0.994), kind: 's' },
        { label: 'S2', price: r2(ltp * 0.988), kind: 's' },
        { label: 'R1', price: r2(ltp * 1.006), kind: 'r' },
        { label: 'R2', price: r2(ltp * 1.012), kind: 'r' },
        { label: 'POC', price: poc, kind: 'poc' },
      ],
    };
    stocks.push(stock);
    shards[stock.sh].stocks.push({ ...stock });
    minute.set(symbol, candles);
    aggr.set(symbol, prof);
  });

  return {
    day,
    minutes,
    orderflow: { open: true, asof: Math.floor(nowMs / 1000), sources: ['Generated showcase data'], stocks },
    shards,
    minute,
    aggr,
  };
}

module.exports = { createShowcaseDataset };
