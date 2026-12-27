'use strict';

/**
 * Read-only views for the Live Market Testing page. Nothing here calls a broker, subscribes to
 * anything or changes what the app alerts on: it reads the state the poll and tick loops keep.
 */

const { getMarketStatus } = require('../market/hours');
const { sessionDay, istDay } = require('../engine/live-path');
const { locateActionableOB, toCandleTuple } = require('../engine/orderblocks');
const { computeSetupScore } = require('../engine/orderblock-ranking');
const { tapeFlowStats } = require('../engine/tape-flow');
const { blockView, atrOf } = require('../engine/block-view');
const { aggregate } = require('../engine/candles');

const FRESH_SEC = 15; // data this recent is shown as live
const STALE_SEC = 90; // nothing for this long (longer than one 60 s poll) is stale
const TIMEFRAMES = [1, 3, 5, 15];

const isDemo = svc =>
  svc.demoMode || svc.state.universeSource === 'SAMPLE' || String(svc.state.sourceMode).startsWith('DEMO');

const ageSec = (stock, now) => (stock?.rxAt ? Math.max(0, Math.round((now - stock.rxAt) / 1000)) : null);

/**
 * DEMO, LIVE or OFFLINE ("not live", with the reason). LIVE needs all of: real stock list, a
 * connected broker, an open market and broker data received in the last STALE_SEC seconds.
 */
function labMode(svc, now = Date.now()) {
  if (svc.simulated) return { mode: 'DEMO', reason: 'SIMULATED', text: 'Simulated benchmark feed. Nothing here is a market price.' };
  if (isDemo(svc)) return { mode: 'DEMO', reason: 'SAMPLE_DATA', text: 'Built-in sample data. Nothing here is a market price.' };
  const off = (reason, text) => ({ mode: 'OFFLINE', reason, text });
  if (!svc.getBrokerClient().isConnected()) return off('BROKER_DISCONNECTED', 'No broker is connected, or its token has expired. Prices shown are old.');
  if (!getMarketStatus(new Date(now)).open) return off('MARKET_CLOSED', `NSE is closed. Showing the last session (${sessionDay(now)}).`);
  let newest = 0;
  for (const s of svc.state.stocksBySymbol.values()) if (s.rxAt > newest) newest = s.rxAt;
  if (!newest || now - newest > STALE_SEC * 1000) return off('NO_RECENT_DATA', `No broker data for over ${STALE_SEC} seconds. Prices shown are old.`);
  return { mode: 'LIVE', reason: null, text: 'Broker market data.' };
}

/** DEMO, OFFLINE, LIVE, DELAYED or STALE for one stock. Only LIVE and DELAYED are current prices. */
function rowState(mode, stock, now) {
  if (mode.mode !== 'LIVE') return mode.mode;
  const age = ageSec(stock, now);
  if (age === null || age > STALE_SEC) return 'STALE';
  return age > FRESH_SEC ? 'DELAYED' : 'LIVE';
}

function diagnostics(svc, now = Date.now()) {
  const broker = svc.getBrokerClient();
  const status = broker.getStatus();
  const zerodha = svc.marketProvider === 'zerodha_mcp';
  let updating = 0;
  let newest = 0;
  for (const s of svc.state.stocksBySymbol.values()) {
    if (s.rxAt > newest) newest = s.rxAt;
    if (s.rxAt && now - s.rxAt <= 60000) updating++;
  }
  return {
    broker: zerodha ? 'Zerodha Kite MCP' : 'Upstox',
    connected: broker.isConnected(),
    transport: zerodha ? 'MCP quote polling (not a WebSocket)' : 'WebSocket V3 + REST quotes',
    feedRunning: Boolean(status.wsConnected),
    feedError: status.wsError || null,
    retryAt: status.wsRetryAt || null,
    silentReconnects: status.wsSilentReconnects || 0,
    badFrames: status.wsBadFrames || 0,
    rateLimitedUntil: broker.rateLimitedUntil > now ? broker.rateLimitedUntil : null,
    lastDataAt: newest || null,
    stocksUpdating: updating,
    universe: svc.state.stocksBySymbol.size,
    universeSource: svc.state.universeSource,
    universeNote: svc.state.universeNote,
    lastError: broker.lastError || svc.state.lastError || null,
    pollErrors: svc.pollStats.errors,
    lastPollAt: svc.state.lastPollAt,
    market: getMarketStatus(new Date(now)).shortText,
    session: isDemo(svc) ? 'sample data' : sessionDay(now),
  };
}

function universe(svc) {
  return [...svc.state.stocksBySymbol.values()]
    .map(s => ({ s: s.symbol, n: s.name || s.symbol, sec: s.sector || 'Other' }))
    .sort((a, b) => a.s.localeCompare(b.s));
}

/**
 * The candles a stock is analysed on and their size in minutes. Live: today's (or the last
 * session's) broker tape only, never a saved Tredye shard of some other day. Demo: the sample's.
 */
function baseCandles(svc, symbol, now) {
  if (isDemo(svc)) {
    const d = svc.state.detailBySymbol.get(symbol);
    return { candles: (d?.candles || []).map(toCandleTuple).filter(Boolean), base: d?.candle_min || 3, source: 'sample fixture' };
  }
  return { candles: svc.livePaths.candles(symbol, now, 1), base: 1, source: 'broker ticks and intraday backfill' };
}

/** Order blocks from the app's own detector on closed 3-minute candles, whatever the chart shows. */
function blocksFor(svc, stock, now) {
  const { candles, base } = baseCandles(svc, stock.symbol, now);
  const three = aggregate(candles, base, 3) || [];
  const detail = { candles: three, candle_min: 3, levels: svc.state.detailBySymbol.get(stock.symbol)?.levels || [] };
  const info = locateActionableOB(stock, detail, svc.state.flowBySymbol[stock.symbol], { nowMs: now });
  const closed = three.filter(c => (c[0] + 180) * 1000 <= now);
  const prox = svc.config.obProximityPct ?? 0.5;
  return {
    info,
    atr: atrOf(closed),
    blocks: info.allOBs.map(ob => blockView(ob, Number(stock.ltp), prox)).sort((a, b) => b.formedAt - a.formedAt),
  };
}

function summary(svc, symbol, mode, now) {
  const s = svc.state.stocksBySymbol.get(symbol);
  if (!s) return { symbol, state: 'UNKNOWN' };
  const flow = svc.state.flowBySymbol[symbol];
  const card = (svc.state.allRanked || []).find(c => c.symbol === symbol);
  const { info, blocks } = blocksFor(svc, s, now);
  const primary = info.primaryOB;
  const near = primary && blocks.find(b => b.bull === primary.bull && b.formedAt === primary.t);
  const state = rowState(mode, s, now);
  return {
    symbol,
    name: s.name || symbol,
    ltp: s.ltp ?? null,
    chgPct: s.chg_pct ?? null,
    side: flow?.side || null,
    agree: flow?.agree ?? null,
    checks: flow?.n ?? null,
    strength: flow?.strengthScore ?? null,
    setupScore: card && flow ? computeSetupScore(card, flow.side !== 'BEAR') : null,
    zone: near ? { bull: near.bull, status: near.status, distPct: near.distPct } : null,
    state,
    current: state === 'LIVE' || state === 'DELAYED',
    ageSec: ageSec(s, now),
    lastDataAt: s.rxAt || null,
  };
}

function snapshot(svc, symbols, now = Date.now()) {
  const mode = labMode(svc, now);
  return { now, mode, diagnostics: diagnostics(svc, now), rows: symbols.map(sym => summary(svc, sym, mode, now)) };
}

function orderFlow(svc, stock, now, since = 0) {
  const demo = isDemo(svc);
  const broker = svc.getBrokerClient();
  const stats = demo ? null : broker.aggressor?.get(stock.symbol);
  const today = stats && stats.dateKey === istDay(now) ? stats : null;
  return {
    aggressor: today && {
      buy: today.buyVol,
      sell: today.sellVol,
      unknown: today.unclassifiedVol,
      delta: today.delta,
      buyPct: today.buyPct,
      buySellRatio: today.sellVol > 0 ? Number((today.buyVol / today.sellVol).toFixed(2)) : null,
      coveragePct: today.coveragePct,
      reliable: today.reliable,
    },
    note: 'Estimated from quote snapshots: each volume step is given one side. It is not exchange trade-by-trade data, and it starts when the feed connected.',
    profile: today ? broker.aggressor.profile(stock.symbol, { bins: 24, now }) : null,
    history: demo ? [] : svc.flowHistory.get(stock.symbol, now).filter(r => r[0] >= since),
    bookImbalancePct: stock.imb ?? null,
    bookBuyQty: stock.depth?.tbq ?? null,
    bookSellQty: stock.depth?.tsq ?? null,
  };
}

/** The app's source tag for buy %, in words. */
const buySource = tag =>
  /_AGGRESSOR$/.test(tag) ? 'estimated from quote snapshots' : /_TAPE$/.test(tag) ? 'estimated from 1-minute candles' : 'Tredye feed';

/** Everything the selected-stock view shows. `since` (tSec) limits candles and flow samples to those that can have changed. */
function stockDetail(svc, symbol, { tf = 3, since = 0, now = Date.now() } = {}) {
  const s = svc.state.stocksBySymbol.get(symbol);
  if (!s) return null;
  const mode = labMode(svc, now);
  const demo = isDemo(svc);
  const flow = svc.state.flowBySymbol[symbol] || null;
  const { candles, base, source } = baseCandles(svc, symbol, now);
  const shown = aggregate(candles, base, tf);
  const { info, atr, blocks } = blocksFor(svc, s, now);
  const session = tapeFlowStats(candles);

  // OHLC: the broker's day values where it sends them, otherwise from the session's candles
  const traded = candles.filter(c => c[5] > 0 || c[2] !== c[3]);
  const fromBars = traded.length
    ? { open: traded[0][1], high: Math.max(...traded.map(c => c[2])), low: Math.min(...traded.map(c => c[3])) }
    : { open: null, high: null, low: null };
  const useDay = !demo && s.dayOpen > 0;

  const oiLive = Boolean(s.oi_src);
  const flowFrom = demo ? 'sample' : svc.state.flowSource === 'TREDYE' ? 'Tredye feed' : 'estimated from 1-minute candles';
  const row = summary(svc, symbol, mode, now);
  const candidate = [...svc.state.topBull, ...svc.state.topBear].some(c => c.symbol === symbol);
  const alertsAllowed = !svc.isLiveSourceMode() || Boolean(getMarketStatus(new Date(now)).open);

  return {
    now,
    mode,
    ...row,
    sector: s.sector || 'Other',
    quote: {
      ltp: s.ltp ?? null,
      prevClose: s.prev ?? null,
      chgPct: s.chg_pct ?? null,
      ...(useDay ? { open: s.dayOpen, high: s.dayHigh ?? null, low: s.dayLow ?? null } : fromBars),
      ohlcFrom: useDay ? 'broker' : 'session candles',
      volume: s.volume ?? null,
      vwap: s.vwap ?? null,
      vwapFrom: s.vwap_src === 'LIVE_QUOTE' ? 'broker average traded price' : flowFrom,
      poc: s.poc ?? null,
      pocFrom: flowFrom,
      cvd: s.cvd ?? null,
      cvdFrom: flowFrom,
      buyPct: s.buy_pct ?? null,
      buyPctFrom: demo ? 'sample' : buySource(s.buy_pct_src),
      bookImbalancePct: s.imb ?? null,
      futOi: oiLive ? s.fut_oi ?? null : null,
      oiChgPct: oiLive || demo ? s.doi ?? null : null,
      // only from futures open interest: never guessed from price and CVD
      buildup: oiLive || demo ? s.buildup ?? null : null,
      lastTradeAt: s.ltt || null,
    },
    flow: flow && { side: flow.side, agree: flow.agree, checks: flow.n, strength: flow.strengthScore, list: flow.checks },
    orderFlow: orderFlow(svc, s, now, since),
    tf,
    candleBase: base,
    candleSource: source,
    candles: shown ? shown.filter(c => c[0] >= since) : null,
    forming: shown?.length && !demo && getMarketStatus(new Date(now)).open && (shown[shown.length - 1][0] + tf * 60) * 1000 > now ? shown[shown.length - 1][0] : null,
    sessionPoc: session?.poc ?? null,
    atr: atr === null ? null : Number(atr.toFixed(2)),
    blocks,
    plan: info.referencePlan && info.primaryOB ? info.referencePlan : null,
    // judged on the block the alert engine holds from the last poll, not the one recomputed above
    explain: svc.signals.explain(symbol, {
      flow,
      obInfo: svc.state.obBySymbol.get(symbol) || info,
      config: svc.config,
      candidate,
      alertsAllowed,
      nowMs: now,
    }),
  };
}

/** What an alert was raised on, saved beside it when it fires. */
function alertContext(svc, alert, ruleConditions, now = alert.createdAt || Date.now()) {
  const s = svc.state.stocksBySymbol.get(alert.symbol);
  const flow = svc.state.flowBySymbol[alert.symbol];
  const card = (svc.state.allRanked || []).find(c => c.symbol === alert.symbol);
  const streakCount = svc.signals.streakBySymbol.get(alert.symbol)?.count || 0;
  const conditions = alert.type === 'FLOW_FLIP'
    ? [{ label: 'Flow turned against an earlier alert', met: true, actual: `${flow?.agree}/${flow?.n} ${flow?.side}`, required: `at least ${svc.config.minAgree ?? 4} on the other side` }]
    : ruleConditions(alert.type, { flow, primaryOB: svc.state.obBySymbol.get(alert.symbol)?.primaryOB, streakCount, config: svc.config });
  const mode = labMode(svc, now);
  return {
    setupScore: card ? computeSetupScore(card, alert.side !== 'BEAR') : null,
    conditions,
    feed: { mode: mode.mode, state: rowState(mode, s, now), ageSec: ageSec(s, now) },
  };
}

module.exports = { TIMEFRAMES, FRESH_SEC, STALE_SEC, isDemo, labMode, rowState, diagnostics, universe, snapshot, stockDetail, blocksFor, baseCandles, alertContext };
