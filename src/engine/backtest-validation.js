'use strict';

/**
 * Keeps the data the order-block rules were chosen on apart from the data used to judge them.
 *
 * The thresholds in OB_RULES were read off the backtest of 2026-08-31 → 2026-11-27
 * (docs/ORDER_BLOCK_BACKTEST.md), so results in that window say how well the rules were fitted, not
 * whether they work. Only sessions after DESIGN_END can test them. Changing a threshold after
 * looking at the later results makes those sessions design data too: move DESIGN_END forward then.
 */

const { OB_RULES } = require('./orderblocks');

const DESIGN_END = '2026-11-27';
// below this, a day-clustered standard error is itself too uncertain to judge with
const MIN_DAYS = 40;
const MIN_TRADES = 200;

/** What the live reference plan does: wick zone, 0.5 × ATR stop, first retest. */
const isLiveSetup = e => e.zoneKind === 'wick' && e.stopKind === 'atr50' && e.touch === 1;

/** The live setup with every live quality preference met. */
const isPreferredSetup = e =>
  isLiveSetup(e) &&
  e.barsSinceBirth < 3 &&
  e.withVwap === true &&
  e.minuteOfDay >= 600 &&
  e.minuteOfDay < OB_RULES.lateMinuteIST &&
  e.zoneAtr >= OB_RULES.idealZoneAtr[0] &&
  e.zoneAtr < OB_RULES.idealZoneAtr[1];

function splitByDesign(events, designEnd = DESIGN_END) {
  return {
    design: events.filter(e => e.date <= designEnd),
    validation: events.filter(e => e.date > designEnd),
  };
}

/**
 * Mean and standard error with trades grouped by session: stocks move together on the same day, so
 * counting every trade as independent would overstate how much has been learned.
 */
function clusteredMean(events, value) {
  const n = events.length;
  if (!n) return { mean: null, se: null, days: 0 };
  const values = events.map(value);
  const mean = values.reduce((s, x) => s + x, 0) / n;
  const byDay = new Map();
  events.forEach((e, i) => byDay.set(e.date, (byDay.get(e.date) || 0) + values[i] - mean));
  const days = byDay.size;
  if (days < 2) return { mean, se: null, days };
  const sumSq = [...byDay.values()].reduce((s, x) => s + x * x, 0);
  return { mean, se: Math.sqrt((days / (days - 1)) * sumSq) / n, days };
}

function assess(events, { target = 1.5, costPct = 0.05 } = {}) {
  const net = clusteredMean(events, e => e.exp[target] - costPct / e.riskPct);
  const edge = clusteredMean(events, e => e.exp[target] - e.control.exp[target]);
  const out = {
    n: events.length,
    days: net.days,
    netR: net.mean,
    netSe: net.se,
    vsControlR: edge.mean,
    vsControlSe: edge.se,
  };
  if (out.days < MIN_DAYS || out.n < MIN_TRADES) out.verdict = 'insufficient data';
  else if (out.netR + 2 * out.netSe < 0) out.verdict = 'loses after costs';
  else if (out.netR - 2 * out.netSe > 0) out.verdict = 'positive after costs in this sample';
  else out.verdict = 'not distinguishable from zero';
  return out;
}

/** Report rows for both periods. */
function validationReport(events, { designEnd = DESIGN_END, costPct = 0.05 } = {}) {
  const periods = splitByDesign(events, designEnd);
  const rows = [];
  for (const [setup, pick] of [['live setup', isLiveSetup], ['all preferences met', isPreferredSetup]]) {
    for (const [period, list] of [['design (in-sample)', periods.design], ['out-of-sample', periods.validation]]) {
      rows.push({ setup, period, ...assess(list.filter(pick), { costPct }) });
    }
  }
  return rows;
}

module.exports = { DESIGN_END, MIN_DAYS, MIN_TRADES, isLiveSetup, isPreferredSetup, splitByDesign, clusteredMean, assess, validationReport };
