'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { backtestDay } = require('../src/engine/ob-backtest');
const { OB_RULES } = require('../src/engine/orderblocks');
const v = require('../src/engine/backtest-validation');

function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A synthetic session with occasional impulses, so blocks form and get retested. */
function session(seed, date) {
  const random = rng(seed);
  const open = Date.parse(`${date}T09:15:00+05:30`) / 1000;
  let px = 500;
  return Array.from({ length: 125 }, (_, i) => {
    const o = px;
    px += (random() - 0.5) * (random() < 0.08 ? 14 : 2);
    return [open + i * 180, o, Math.max(o, px) + random(), Math.min(o, px) - random(), px, Math.round(100 + random() * 900)];
  });
}

test('no look-ahead: the trades up to any bar are the same whether or not the session goes on', () => {
  // what is known at entry; outcomes and the control rightly use later bars. Several blocks can be
  // touched on one bar, so trades are compared as whole records.
  const atEntry = e => JSON.stringify([e.side, e.zoneKind, e.stopKind, e.touch, e.barOfDay, e.barsSinceBirth, e.zonePct, e.zoneAtr, e.str, e.volRatio, e.fvg, e.excursionAtr, e.withVwap, e.dayMovePct, e.riskPct, e.R]);
  const trades = (bars, upTo) => backtestDay(bars, { rng: () => 0.5 }).filter(e => e.barOfDay <= upTo).map(atEntry).sort();
  let checked = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const day = session(seed, '2026-12-01');
    // from bar 19: the engine ignores sessions shorter than 20 bars
    for (let cut = 19; cut < day.length; cut++) {
      const known = trades(day.slice(0, cut + 1), cut);
      assert.deepEqual(known, trades(day, cut), `seed ${seed}: trades up to bar ${cut} change with later bars`);
      if (cut === day.length - 1) checked += known.length;
    }
  }
  assert.ok(checked > 100, `only ${checked} trades checked`);
});

test('the live setup is the stop the live reference plan uses', () => {
  assert.equal(OB_RULES.stopAtr, 0.5);
  assert.ok(v.isLiveSetup({ zoneKind: 'wick', stopKind: 'atr50', touch: 1 }));
  assert.ok(!v.isLiveSetup({ zoneKind: 'wick', stopKind: 'zone25', touch: 1 }));
});

const trade = (date, net) => ({ date, zoneKind: 'wick', stopKind: 'atr50', touch: 1, riskPct: 0.5, exp: { 1.5: net + 0.1 }, control: { exp: { 1.5: 0 } } });
const dates = (from, n) => Array.from({ length: n }, (_, i) => new Date(Date.parse(from) + i * 86400000).toISOString().slice(0, 10));

test('design and out-of-sample sessions never mix', () => {
  const events = [trade('2026-11-27', 1), trade('2026-11-28', -1), trade('2026-08-31', 1)];
  const { design, validation } = v.splitByDesign(events);
  assert.deepEqual(design.map(e => e.date), ['2026-11-27', '2026-08-31']);
  assert.deepEqual(validation.map(e => e.date), ['2026-11-28']);
});

test('the verdict needs enough sessions, not just enough trades, and allows for noise', () => {
  const many = (ds, per, net) => ds.flatMap((d, i) => Array.from({ length: per }, () => trade(d, net(i))));
  assert.equal(v.assess(many(dates('2027-01-01', 5), 1000, () => 1)).verdict, 'insufficient data');
  assert.equal(v.assess(many(dates('2027-01-01', 60), 5, i => (i % 2 ? 0.2 : 0.4))).verdict, 'positive after costs in this sample');
  assert.equal(v.assess(many(dates('2027-01-01', 60), 5, i => (i % 2 ? -0.2 : -0.4))).verdict, 'loses after costs');
  assert.equal(v.assess(many(dates('2027-01-01', 60), 5, i => (i % 2 ? 1 : -0.9))).verdict, 'not distinguishable from zero');
});

test('trades from the same session count as one observation, not many', () => {
  const one = dates('2027-01-01', 50).flatMap((d, i) => [trade(d, i % 2 ? 1 : -1)]);
  const copies = one.flatMap(e => Array.from({ length: 100 }, () => e));
  assert.ok(Math.abs(v.assess(one).netSe - v.assess(copies).netSe) < 1e-9);
});

test('the runner reports both periods from an offline cache', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-bt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const days = ['2026-11-25', '2026-11-26', '2026-12-01', '2026-12-02'];
  const candles = days.flatMap((d, i) => session(i + 1, d));
  fs.writeFileSync(path.join(dir, 'SYN.json'), JSON.stringify({ symbol: 'SYN', from: '2026-01-01', to: '2030-01-01', candles }));
  const root = path.join(__dirname, '..');
  const out = execFileSync(process.execPath, ['scripts/backtest-ob.js', '--offline', '--symbols', 'SYN', '--cache-dir', dir, '--days', '3650', '--quiet'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, MARKET_DATA_PROVIDER: 'upstox' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  assert.match(out, /design ≤ 2026-11-27 < out-of-sample/);
  assert.match(out, /live setup\s+out-of-sample\s+n\s+\d+ days\s+2 .*insufficient data/);
});
