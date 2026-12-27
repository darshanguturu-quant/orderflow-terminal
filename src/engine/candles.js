'use strict';

/** Candle helpers for the Live Lab. Tuples are [tSec, open, high, low, close, volume]. */

const sessionStartSec = tSec => {
  const day = new Date(tSec * 1000 + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  return Date.parse(`${day}T09:15:00+05:30`) / 1000;
};

/** A bucket with no trades, which the live tape fills with the previous close. */
const isGap = c => !(c[5] > 0) && c[1] === c[2] && c[2] === c[3] && c[3] === c[4];

/**
 * `tf`-minute candles from `base`-minute ones, bucketed from 09:15 IST. Returns null when `tf` is
 * not a multiple of `base`: finer candles cannot be made out of coarser ones. A bucket holding only
 * gap fills stays a gap.
 */
function aggregate(candles, base, tf) {
  if (!(tf >= base) || tf % base !== 0) return null;
  if (tf === base) return candles.map(c => c.slice(0, 6));
  const out = [];
  let cur = null;
  let curKey = null;
  for (const c of candles) {
    const start = sessionStartSec(c[0]);
    const key = start + Math.floor((c[0] - start) / (tf * 60)) * tf * 60;
    if (key !== curKey) {
      cur = [key, c[1], c[2], c[3], c[4], c[5] || 0];
      cur.gap = isGap(c);
      curKey = key;
      out.push(cur);
    } else if (!isGap(c)) {
      if (cur.gap) {
        cur[1] = c[1];
        cur[2] = c[2];
        cur[3] = c[3];
        cur.gap = false;
      }
      cur[2] = Math.max(cur[2], c[2]);
      cur[3] = Math.min(cur[3], c[3]);
      cur[4] = c[4];
      cur[5] += c[5] || 0;
    }
  }
  return out.map(c => c.slice(0, 6));
}

module.exports = { aggregate, isGap };
