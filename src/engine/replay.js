'use strict';

const { aggregate, isGap } = require('./candles');
const { locateActionableOB } = require('./orderblocks');
const { blockView, atrOf } = require('./block-view');

const ZONE_MIN = 3; // the candle size the app detects blocks and alerts on
const HORIZONS_MIN = [5, 15, 30];

/**
 * Replays one session bar by bar. Frame i is computed from the first i+1 three-minute candles only,
 * with the clock set to that candle's close, so it is what the live engine could have known then.
 * No alerts are made up here: the live alert rules need book and trade-side data that candles do
 * not hold. `events` are price events computed from candles (first detection, touch, invalidation).
 */
function replaySession(candles, baseMin, { proximityPct = 0.5 } = {}) {
  const bars = aggregate(candles, baseMin, ZONE_MIN) || candles.map(c => c.slice(0, 6));
  const zoneMin = aggregate(candles, baseMin, ZONE_MIN) ? ZONE_MIN : baseMin;
  const frames = [];
  const events = [];
  const seen = new Map(); // "bull:formedAt" -> { retested, invalidated }

  for (let i = 0; i < bars.length; i++) {
    const upto = bars.slice(0, i + 1);
    const at = bars[i][0] + zoneMin * 60;
    const ltp = bars[i][4];
    const info = locateActionableOB({ ltp }, { candles: upto, candle_min: zoneMin }, null, { nowMs: at * 1000 });
    const blocks = info.allOBs.map(ob => blockView(ob, ltp, proximityPct));
    frames.push({ at, ltp, atr: atrOf(upto), blocks });

    for (const b of blocks) {
      const key = `${b.bull}:${b.formedAt}`;
      const known = seen.get(key);
      const note = type => events.push({ at, type, bull: b.bull, formedAt: b.formedAt, top: b.top, bot: b.bot, price: ltp, after: outcomes(bars, i, ltp, b.bull, zoneMin) });
      if (!known) note('DETECTED');
      if (b.retested && !known?.retested) note('TOUCHED');
      if (b.invalidated && !known?.invalidated) note('INVALIDATED');
      seen.set(key, { retested: known?.retested || b.retested, invalidated: known?.invalidated || b.invalidated });
    }
  }
  return { zoneMin, frames, events };
}

/** % move in the block's direction N minutes after the event; null when the session ended first. */
function outcomes(bars, i, price, bull, barMin) {
  const out = {};
  for (const m of HORIZONS_MIN) {
    const later = bars[i + Math.ceil(m / barMin)];
    out[`m${m}`] = later && !isGap(later) && price > 0 ? Number((((later[4] - price) / price) * 100 * (bull ? 1 : -1)).toFixed(3)) : null;
  }
  return out;
}

module.exports = { replaySession, ZONE_MIN };
