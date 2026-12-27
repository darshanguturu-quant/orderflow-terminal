'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createShowcaseDataset } = require('../src/service/showcase');
const FNO = require('../src/market/fno-sectors.json');

test('showcase data covers every F&O stock with consistent, repeatable candles', () => {
  const now = Date.parse('2026-12-27T12:00:00+05:30'); // a Sunday: the last session is shown
  const a = createShowcaseDataset(now);
  assert.strictEqual(a.day, '2026-12-24');
  assert.strictEqual(a.orderflow.stocks.length, Object.keys(FNO).length);
  for (const s of a.orderflow.stocks) {
    const candles = a.minute.get(s.symbol);
    assert.strictEqual(candles.length, 375);
    assert.ok(candles.every(c => c[2] >= Math.max(c[1], c[4]) && c[3] <= Math.min(c[1], c[4]) && c[3] > 0 && c[5] > 0), s.symbol);
    assert.strictEqual(s.ltp, candles[374][4]);
  }
  assert.deepStrictEqual(createShowcaseDataset(now).orderflow.stocks[0], a.orderflow.stocks[0]);
});

test('showcase data stops at the current minute while the session trades', () => {
  const d = createShowcaseDataset(Date.parse('2026-12-28T10:15:00+05:30'));
  assert.strictEqual(d.day, '2026-12-28');
  assert.strictEqual(d.minutes, 60);
});
