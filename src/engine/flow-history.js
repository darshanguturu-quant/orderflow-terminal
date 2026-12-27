'use strict';

const { istDateKey } = require('./aggressor');

/**
 * One order-flow sample per stock per minute, for today only, so pressure can be seen changing.
 * A later sample in the same minute replaces the earlier one. Bounded by construction: a session
 * has 375 minutes, and the cap covers polling outside it.
 */
class FlowHistory {
  constructor({ maxMinutes = 480 } = {}) {
    this.maxMinutes = maxMinutes;
    this.day = '';
    this.bySymbol = new Map();
  }

  record(symbol, nowMs, { buy = null, sell = null, unknown = null, imb = null, ltp = null }) {
    const day = istDateKey(nowMs);
    if (day !== this.day) {
      this.day = day;
      this.bySymbol.clear();
    }
    let rows = this.bySymbol.get(symbol);
    if (!rows) this.bySymbol.set(symbol, (rows = []));
    const t = Math.floor(nowMs / 60000) * 60;
    const row = [t, buy, sell, unknown, imb, ltp];
    if (rows.length && rows[rows.length - 1][0] === t) rows[rows.length - 1] = row;
    else {
      rows.push(row);
      if (rows.length > this.maxMinutes) rows.shift();
    }
  }

  /** [[tSec, buyVol, sellVol, unknownVol, bookImbalance, ltp]] for today, oldest first. */
  get(symbol, nowMs = Date.now()) {
    return istDateKey(nowMs) === this.day ? this.bySymbol.get(symbol) || [] : [];
  }
}

module.exports = { FlowHistory };
