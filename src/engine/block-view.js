'use strict';

const { OB_RULES } = require('./orderblocks');

/**
 * Display status of a block from locateActionableOB. It only renames what the engine already
 * decided, plus APPROACHING: an untouched or held zone within the alert proximity setting.
 */
function displayStatus(ob, proximityPct) {
  if (ob.invalidated) return 'INVALIDATED';
  if ((ob.status === 'UNTESTED' || ob.status === 'RETESTED_HELD') && ob.distPct > 0 && ob.distPct <= proximityPct) return 'APPROACHING';
  return ob.status;
}

/** Average candle range of the last closed candles, as locateActionableOB measures it. */
function atrOf(candles) {
  const tail = candles.slice(-OB_RULES.atrLookback);
  return tail.length ? tail.reduce((s, c) => s + Math.max(0, c[2] - c[3]), 0) / tail.length : null;
}

function blockView(ob, ltp, proximityPct) {
  return {
    bull: ob.bull,
    formedAt: ob.t,
    timeIST: ob.timeIST,
    top: ob.top,
    bot: ob.bot,
    width: Number((ob.top - ob.bot).toFixed(2)),
    widthPct: ltp > 0 ? Number((((ob.top - ob.bot) / ltp) * 100).toFixed(2)) : null,
    zoneAtr: ob.zoneAtr,
    distPct: ob.distPct,
    position: !(ltp > 0) ? null : ltp > ob.top ? 'ABOVE' : ltp < ob.bot ? 'BELOW' : 'INSIDE',
    strength: ob.str,
    quality: ob.quality,
    qualityNotes: ob.qualityNotes,
    retested: Boolean(ob.mit),
    invalidated: Boolean(ob.invalidated),
    status: displayStatus(ob, proximityPct),
  };
}

module.exports = { blockView, displayStatus, atrOf };
