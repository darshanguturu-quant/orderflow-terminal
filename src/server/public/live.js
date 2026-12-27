'use strict';

/* Live Market Testing page. All text goes in with textContent; all data comes from /api/lab/*. */
(function () {
  const { CandleChart, drawLine, time } = window.LabChart;
  const REFRESH_MS = 2000;
  const FULL_EVERY = 30; // refetch all candles now and then: a backfill can correct earlier ones
  const QUICK = ['RELIANCE', 'HDFCBANK', 'ICICIBANK', 'SBIN', 'INFY', 'TCS', 'TATAMOTORS', 'TMPV', 'BHARTIARTL', 'AXISBANK', 'LT', 'ITC'];
  const STORE = 'liveLab';

  const $ = id => document.getElementById(id);
  const saved = JSON.parse(localStorage.getItem(STORE) || '{}');
  const ui = {
    watch: Array.isArray(saved.watch) ? saved.watch : [],
    selected: saved.selected || null,
    tf: saved.tf || 3,
    running: true,
    side: '',
    tab: 'live',
    universe: [],
    candles: [],
    history: [],
    ticks: 0,
    timer: null,
    lastOk: 0,
  };
  const persist = () => localStorage.setItem(STORE, JSON.stringify({ watch: ui.watch, selected: ui.selected, tf: ui.tf }));

  const chart = new CandleChart($('chart'));
  const replayChart = new CandleChart($('rChart'));
  const cvdCanvas = document.createElement('canvas');
  $('cvdChart').append(cvdCanvas);

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') node.className = v;
      else if (k === 'on') node.addEventListener('click', v);
      else node.setAttribute(k, v);
    }
    node.append(...children.filter(c => c !== null && c !== undefined).map(c => (c instanceof Node ? c : String(c))));
    return node;
  }
  const none = v => v === null || v === undefined || Number.isNaN(v);
  const num = (v, d = 2) => (none(v) ? '—' : Number(v).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d }));
  const int = v => (none(v) ? '—' : Math.round(v).toLocaleString('en-IN'));
  const pct = v => (none(v) ? '—' : `${v > 0 ? '+' : ''}${Number(v).toFixed(2)}%`);
  const tone = v => (v > 0 ? 'up' : v < 0 ? 'down' : '');
  const clock = ms => (ms ? new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' }) : '—');
  const rows = (tbody, list, empty) => {
    const width = tbody.closest('table').querySelectorAll('th').length;
    tbody.replaceChildren(...(list.length ? list : [el('tr', null, el('td', { colspan: width, class: 'muted' }, empty))]));
  };

  async function get(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    return body;
  }

  function setMode(mode) {
    const badge = $('modeBadge');
    const kind = ui.tab === 'replay' ? 'replay' : mode.mode.toLowerCase();
    badge.className = `badge ${kind}`;
    badge.textContent = ui.tab === 'replay' ? 'REPLAY' : mode.mode === 'OFFLINE' ? 'NOT LIVE' : mode.mode;
    $('modeText').textContent = ui.tab === 'replay' ? 'Historical data.' : mode.text;
  }

  function setDiagnostics(d) {
    const item = (label, value, bad) => el('span', bad ? { class: 'bad' } : null, `${label} `, el('b', null, value));
    $('diag').replaceChildren(
      item('Broker', `${d.broker}: ${d.connected ? 'connected' : 'not connected'}`, !d.connected),
      item('Feed', `${d.feedRunning ? 'running' : 'down'} · ${d.transport}`, !d.feedRunning),
      item('Last data', clock(d.lastDataAt)),
      item('Stocks updating (60 s)', `${d.stocksUpdating} of ${d.universe}`, d.connected && d.stocksUpdating === 0),
      item('Market', d.market),
      item('Session shown', d.session),
      item('Poll errors', d.pollErrors, d.pollErrors > 0),
      item('Reconnects', d.silentReconnects),
      item('Bad frames', d.badFrames, d.badFrames > 0),
      ...(d.feedError ? [item('Feed error', d.feedError, true)] : []),
      ...(d.rateLimitedUntil ? [item('Rate limited until', clock(d.rateLimitedUntil), true)] : []),
      ...(d.lastError ? [item('Last API error', d.lastError, true)] : []),
      ...(d.universeNote ? [item('Stock list', d.universeNote)] : [])
    );
  }

  // ---------- stock selection ----------

  function add(symbol) {
    if (!ui.watch.includes(symbol)) {
      if (ui.watch.length >= 100) return;
      ui.watch.push(symbol);
    }
    select(symbol);
    $('search').value = '';
    renderResults();
  }
  function remove(symbol) {
    ui.watch = ui.watch.filter(s => s !== symbol);
    if (ui.selected === symbol) select(ui.watch[0] || null);
    else {
      persist();
      tick();
    }
  }
  function select(symbol) {
    ui.selected = symbol;
    ui.candles = [];
    ui.history = [];
    persist();
    $('detail').hidden = true;
    $('empty').hidden = Boolean(symbol);
    chart.offset = 0;
    tick();
  }

  function renderResults() {
    const q = $('search').value.trim().toUpperCase();
    const hits = q
      ? ui.universe
          .filter(s => s.s.includes(q) || s.n.toUpperCase().includes(q))
          .sort((a, b) => Number(b.s.startsWith(q)) - Number(a.s.startsWith(q)) || a.s.localeCompare(b.s))
          .slice(0, 20)
      : [];
    $('results').replaceChildren(
      ...hits.map(s => el('li', null, el('button', { type: 'button', on: () => add(s.s) }, `${s.s} · ${s.n}`))),
      ...(q && !hits.length ? [el('li', { class: 'muted' }, 'Not in the current stock list.')] : [])
    );
  }

  async function loadUniverse() {
    try {
      const u = await get('/api/lab/universe');
      ui.universe = u.stocks;
      const known = new Set(u.stocks.map(s => s.s));
      $('quick').replaceChildren(...QUICK.filter(s => known.has(s)).map(s => el('button', { type: 'button', on: () => add(s) }, `+ ${s}`)));
      const current = $('rSymbol').value;
      $('rSymbol').replaceChildren(...u.stocks.map(s => el('option', { value: s.s }, s.s)));
      $('rSymbol').value = current && known.has(current) ? current : ui.selected && known.has(ui.selected) ? ui.selected : u.stocks[0]?.s || '';
      renderResults();
    } catch {
      // retried on the next interval
    }
  }

  // ---------- live view ----------

  function renderWatch(list) {
    const shown = list.filter(r => !ui.side || r.side === ui.side);
    rows(
      $('watch'),
      shown.map(r =>
        el(
          'tr',
          { class: `${r.symbol === ui.selected ? 'sel' : ''} ${r.current ? '' : 'old'}`, on: () => select(r.symbol) },
          el('td', null, r.symbol, r.state === 'UNKNOWN' ? el('span', { class: 'tag' }, 'NOT LISTED') : el('span', { class: `tag ${r.state}` }, r.state)),
          el('td', { class: 'price', title: `Last data ${clock(r.lastDataAt)}` }, num(r.ltp)),
          el('td', { class: tone(r.chgPct) }, pct(r.chgPct)),
          el('td', { class: r.side === 'BULL' ? 'up' : r.side === 'BEAR' ? 'down' : '' }, r.side ? `${r.side === 'BULL' ? '▲' : r.side === 'BEAR' ? '▼' : '■'} ${r.agree}/${r.checks}` : '—'),
          el('td', { class: r.zone ? (r.zone.bull ? 'up' : 'down') : '' }, r.zone ? `${r.zone.bull ? '▲' : '▼'} ${r.zone.status.replace('_', ' ')}` : '—'),
          el('td', null, el('button', { type: 'button', 'aria-label': `Remove ${r.symbol}`, on: e => { e.stopPropagation(); remove(r.symbol); } }, '×'))
        )
      ),
      ui.watch.length ? 'No monitored stock matches the filter.' : 'Watchlist is empty.'
    );
  }

  const tile = (label, value, source, cls) => el('div', { class: 'tile' }, el('div', { class: 'l' }, label), el('div', { class: `v ${cls || ''}` }, value), source ? el('div', { class: 's' }, source) : null);
  const relation = (ltp, level) => (ltp > 0 && level > 0 ? (ltp > level ? 'price above' : ltp < level ? 'price below' : 'price at') : null);

  function renderDetail(d) {
    $('detail').hidden = false;
    $('empty').hidden = true;
    $('dTitle').textContent = `${d.symbol} · ${d.name} · ${d.sector}`;
    $('dState').className = `tag ${d.state}`;
    $('dState').textContent = d.current ? `${d.state} · ${d.ageSec}s old` : `${d.state} · not a current price${d.lastDataAt ? ` (last data ${clock(d.lastDataAt)})` : ''}`;

    const q = d.quote;
    $('quote').className = `tiles ${d.current ? '' : 'old'}`;
    $('quote').replaceChildren(
      tile(d.current ? 'Last traded price' : 'Last known price', num(q.ltp), q.lastTradeAt ? `traded ${clock(q.lastTradeAt)}` : null),
      tile('Change', pct(q.chgPct), null, tone(q.chgPct)),
      tile('Open', num(q.open), q.ohlcFrom),
      tile('High', num(q.high), q.ohlcFrom),
      tile('Low', num(q.low), q.ohlcFrom),
      tile('Previous close', num(q.prevClose)),
      tile('Volume', int(q.volume)),
      tile('VWAP', num(q.vwap), [q.vwapFrom, relation(q.ltp, q.vwap)].filter(Boolean).join(' · ')),
      tile('POC', num(q.poc), [q.pocFrom, relation(q.ltp, q.poc)].filter(Boolean).join(' · ')),
      tile('CVD', int(q.cvd), q.cvdFrom, tone(q.cvd)),
      tile('Buy %', q.buyPct === null ? '—' : num(q.buyPct, 1), String(q.buyPctFrom || '')),
      tile('Book imbalance', pct(q.bookImbalancePct), 'resting orders, not trades', tone(q.bookImbalancePct)),
      tile('Futures OI', int(q.futOi), q.futOi === null ? 'not available' : 'near + next month'),
      tile('OI change', pct(q.oiChgPct), null, tone(q.oiChgPct)),
      tile('Build-up', q.buildup || '—', q.buildup ? null : 'needs futures OI')
    );

    if (d.candles) {
      chart.set({ candles: ui.candles, blocks: d.blocks, forming: d.forming, poc: d.sessionPoc, barSec: d.tf * 60, levels: d.plan ? [{ label: 'Invalidation', price: d.plan.invalidation }, { label: 'T1', price: d.plan.target1 }, { label: 'T2', price: d.plan.target2 }] : [] });
      $('chartNote').textContent = `${d.candleSource}; session candles only. Completed candles can be corrected when the broker backfill arrives (every 15 minutes). A dot under the chart marks a slot with no trades or no data.`;
    } else {
      chart.set({ candles: [] });
      $('chartNote').textContent = `${d.tf}-minute candles cannot be made from ${d.candleBase}-minute data. Choose ${d.candleBase} or a multiple of it.`;
    }

    $('atr').textContent = `ATR (14 closed 3-minute candles): ${num(d.atr)}`;
    rows($('blocks'), d.blocks.map(b => el('tr', null,
      el('td', { class: b.bull ? 'up' : 'down' }, b.bull ? '▲ Bullish' : '▼ Bearish'),
      el('td', null, b.timeIST), el('td', null, num(b.bot)), el('td', null, num(b.top)),
      el('td', null, b.position || '—'), el('td', null, b.distPct === null ? '—' : `${b.distPct.toFixed(2)}%`),
      el('td', null, `${num(b.width)} (${b.widthPct}%)`), el('td', null, none(b.zoneAtr) ? '—' : b.zoneAtr),
      el('td', { title: b.qualityNotes.join(', ') }, `${b.quality}${b.qualityNotes.length ? ` (${b.qualityNotes.join(', ')})` : ''}`),
      el('td', null, b.retested ? 'yes' : 'no'), el('td', null, el('b', null, b.status))
    )), 'No order block in this session’s closed candles.');
    $('plan').textContent = d.plan ? `Reference levels for review only: invalidation ${num(d.plan.invalidation)}, T1 ${num(d.plan.target1)}, T2 ${num(d.plan.target2)}.` : '';

    renderFlow(d);
    renderExplain(d);
  }

  function renderFlow(d) {
    const o = d.orderFlow;
    const a = o.aggressor;
    $('flowNote').textContent = a
      ? `${o.note} Covers ${a.coveragePct}% of today’s volume${a.reliable ? '.' : ' — too few samples to rely on yet.'}`
      : `No trade-side estimate yet (needs the live broker feed today). ${o.note}`;
    $('pressure').replaceChildren(
      tile('Aggressive buy (est.)', a ? int(a.buy) : '—', null, a ? 'up' : ''),
      tile('Aggressive sell (est.)', a ? int(a.sell) : '—', null, a ? 'down' : ''),
      tile('Unknown side', a ? int(a.unknown) : '—'),
      tile('Buy / sell ratio', a && a.buySellRatio !== null ? a.buySellRatio : '—'),
      tile('Net (buy − sell)', a ? int(a.delta) : '—', null, a ? tone(a.delta) : ''),
      tile('Book buy qty', int(o.bookBuyQty), 'resting'),
      tile('Book sell qty', int(o.bookSellQty), 'resting')
    );
    drawLine(cvdCanvas, o.history.filter(h => h[1] !== null && h[1] !== undefined).map(h => [h[0], h[1] - h[2]]));

    const p = o.profile;
    if (!p) $('profile').replaceChildren(el('div', { class: 'muted' }, 'Needs classified volume from the live feed.'));
    else {
      const max = Math.max(1, ...p.b.map((b, i) => b + p.s[i] + p.u[i]));
      const step = (p.hi - p.lo) / p.b.length;
      const bars = p.b.map((b, i) => {
        const part = (v, color) => { const s = el('i'); s.style.width = `${(v / max) * 100}%`; s.style.background = color; return s; };
        return el('div', { class: 'bar', title: `buy ${int(b)} · sell ${int(p.s[i])} · unknown ${int(p.u[i])}` },
          el('span', null, num(p.lo + i * step)), el('div', { class: 'stack' }, part(b, '#199e70'), part(p.s[i], '#e66767'), part(p.u[i], '#5b6679')));
      });
      $('profile').replaceChildren(...bars.reverse());
    }
    $('checks').replaceChildren(...(d.flow?.list || []).map(c => el('li', { class: c.bull ? 'up' : c.bear ? 'down' : 'muted' }, `${c.bull ? '▲' : c.bear ? '▼' : '■'} ${c.label}: ${c.state}`)));
  }

  function renderExplain(d) {
    const line = c => el('li', { class: c.met ? 'up' : 'down' }, `${c.met ? '✓' : '✗'} ${c.label}${c.actual !== undefined ? `: ${c.actual}` : ''}${c.required ? ` (needs ${c.required})` : ''}`);
    const e = d.explain;
    $('explain').replaceChildren(
      el('div', { class: 'muted' }, `Flow ${d.flow ? `${d.flow.side}, strength ${d.flow.strength}/100, ${d.flow.agree}/${d.flow.checks} signals agreeing` : 'not scored'} · setup score ${d.setupScore ?? '—'} · data ${d.state}. Rules use the values held at the last poll.`),
      el('div', { class: 'rule' }, el('b', null, 'For any alert'), el('ul', null, ...e.gates.map(line))),
      ...e.rules.map(r => el('div', { class: 'rule' },
        el('b', null, `${r.type}: ${r.qualifies ? (r.coolingDown ? 'qualifies, already alerted (cooling down)' : 'qualifies') : 'does not qualify'}`),
        el('ul', null, ...r.conditions.map(line))))
    );
  }

  async function loadAlerts(list) {
    if (!ui.watch.length) return rows($('alerts'), [], 'Add stocks to see their alerts.');
    const { alerts } = await get(`/api/lab/alerts?symbols=${encodeURIComponent(ui.watch.join(','))}${ui.side ? `&side=${ui.side}` : ''}`);
    const bySymbol = new Map(list.map(r => [r.symbol, r]));
    rows($('alerts'), alerts.map(a => {
      const now = bySymbol.get(a.symbol);
      const why = a.context ? a.context.conditions.map(c => `${c.met ? '✓' : '✗'} ${c.label}: ${c.actual}`).join('\n') : 'no saved conditions';
      const feed = a.context ? `${a.context.feed.state}${a.context.feed.ageSec === null ? '' : ` ${a.context.feed.ageSec}s`}` : '';
      return el('tr', { title: `${a.message}\n\n${why}` },
        el('td', null, new Date(a.created_at).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })),
        el('td', null, a.symbol), el('td', null, a.type), el('td', { class: a.side === 'BULL' ? 'up' : 'down' }, a.side),
        el('td', null, num(a.ltp)), el('td', null, now?.current ? num(now.ltp) : '—'),
        el('td', null, `${a.agree ?? '—'}/${a.total_checks ?? '—'} · ${a.strength_score ?? '—'}`),
        el('td', null, a.context?.setupScore ?? '—'),
        el('td', null, a.ob_bot ? `${num(a.ob_bot)}–${num(a.ob_top)}` : '—'),
        el('td', null, `${a.source_mode || '—'} ${feed}`),
        el('td', { class: tone(a.ret_15m) }, pct(a.ret_15m)));
    }), 'No alerts for these stocks.');
  }

  async function tick() {
    clearTimeout(ui.timer);
    if (!ui.running || ui.tab !== 'live') return;
    const symbol = ui.selected;
    try {
      const snap = await get(`/api/lab/snapshot?symbols=${encodeURIComponent(ui.watch.join(','))}`);
      setMode(snap.mode);
      setDiagnostics(snap.diagnostics);
      renderWatch(snap.rows);
      if (symbol) {
        const full = !ui.candles.length || ui.ticks % FULL_EVERY === 0;
        const since = full ? 0 : ui.candles[Math.max(0, ui.candles.length - 3)][0];
        const tf = ui.tf;
        const d = await get(`/api/lab/stock/${encodeURIComponent(symbol)}?tf=${tf}&since=${since}`);
        if (symbol === ui.selected && tf === ui.tf) {
          if (d.candles) ui.candles = full ? d.candles : ui.candles.filter(c => c[0] < since).concat(d.candles);
          // flow samples arrive for the same window as the candles
          d.orderFlow.history = ui.history = full ? d.orderFlow.history : ui.history.filter(h => h[0] < since).concat(d.orderFlow.history);
          renderDetail(d);
        }
      }
      if (ui.ticks % 5 === 0) await loadAlerts(snap.rows);
      ui.ticks++;
      ui.lastOk = Date.now();
      $('refresh').textContent = `Updated ${clock(ui.lastOk)} · every ${REFRESH_MS / 1000}s`;
    } catch (err) {
      // the page cannot reach the app: whatever is on screen is now old
      setMode({ mode: 'OFFLINE', text: 'The app is not responding. Everything on screen is old.' });
      $('quote').className = 'tiles old';
      for (const tr of $('watch').children) tr.classList.add('old');
      $('dState').className = 'tag STALE';
      $('dState').textContent = 'STALE · no connection to the app';
      $('refresh').textContent = `Refresh failed (${err.message}); last good ${clock(ui.lastOk)}`;
    }
    clearTimeout(ui.timer);
    ui.timer = setTimeout(tick, REFRESH_MS);
  }

  // ---------- replay ----------

  const replay = { data: null, timer: null };

  async function loadSessions() {
    const { sessions } = await get('/api/lab/replay/sessions');
    $('rDay').replaceChildren(...sessions.map(d => el('option', { value: d }, d)));
  }

  function renderReplay() {
    const r = replay.data;
    if (!r) return;
    const i = Number($('rSlider').value);
    const frame = r.frames[i];
    const at = frame.at;
    // only candles that had closed by this moment
    replayChart.set({ candles: r.candles.filter(c => c[0] + r.base * 60 <= at), blocks: frame.blocks, barSec: r.zoneMin * 60 });
    $('rTime').textContent = `${time(at)} IST · ${num(frame.ltp)}`;
    rows($('rBlocks'), frame.blocks.map(b => el('tr', null,
      el('td', { class: b.bull ? 'up' : 'down' }, b.bull ? '▲ Bullish' : '▼ Bearish'), el('td', null, b.timeIST),
      el('td', null, num(b.bot)), el('td', null, num(b.top)), el('td', null, b.distPct === null ? '—' : `${b.distPct.toFixed(2)}%`),
      el('td', null, b.quality), el('td', null, b.status))), 'No block yet at this time.');
    rows($('rEvents'), r.events.filter(e => e.at <= at).map(e => el('tr', null,
      el('td', null, time(e.at)), el('td', null, e.type), el('td', { class: e.bull ? 'up' : 'down' }, e.bull ? 'Bullish' : 'Bearish'),
      el('td', null, `${num(e.bot)}–${num(e.top)}`), el('td', null, num(e.price)),
      // a later return is shown only once the replay has reached it
      ...[5, 15, 30].map(m => el('td', { class: e.at + m * 60 <= at ? tone(e.after[`m${m}`]) : 'muted' }, e.at + m * 60 <= at ? pct(e.after[`m${m}`]) : 'not yet')))), 'No events yet.');
    const recorded = [
      ...r.alerts.map(a => ({ ms: a.created_at, cells: [a.type, a.side, num(a.ltp), `${a.agree}/${a.total_checks}`, '—', '—', a.created_at / 1000 + 900 <= at ? pct(a.ret_15m) : 'not yet'] })),
      ...r.flow.map(f => ({ ms: f.ts, cells: ['poll', f.side || '—', num(f.ltp), `${f.agree ?? '—'}/${f.checks ?? '—'}`, f.buyPct ?? '—', f.imb ?? '—', ''] })),
    ].filter(x => x.ms / 1000 <= at).sort((a, b) => b.ms - a.ms).slice(0, 100);
    rows($('rRecorded'), recorded.map(x => el('tr', null, el('td', null, clock(x.ms)), ...x.cells.map(c => el('td', null, c)))),
      'Nothing recorded: the app was not running live for this stock that day (or this is sample data).');
  }

  function stopPlay() {
    clearInterval(replay.timer);
    replay.timer = null;
    $('rPlay').textContent = 'Play';
  }

  $('rLoad').addEventListener('click', async () => {
    stopPlay();
    replay.data = null;
    $('rStatus').textContent = 'Loading…';
    try {
      const data = await get(`/api/lab/replay?symbol=${encodeURIComponent($('rSymbol').value)}&day=${encodeURIComponent($('rDay').value)}`);
      replay.data = data;
      $('rSlider').max = String(data.frames.length - 1);
      $('rSlider').value = '0';
      $('rStatus').textContent = `${data.symbol} · ${data.day} · ${data.source} · ${data.candles.length} candles of ${data.base} min`;
      renderReplay();
    } catch (err) {
      $('rStatus').textContent = err.message;
      replayChart.set({ candles: [] });
    }
  });
  $('rSlider').addEventListener('input', renderReplay);
  $('rPlay').addEventListener('click', () => {
    if (replay.timer) return stopPlay();
    if (!replay.data) return undefined;
    $('rPlay').textContent = 'Pause';
    replay.timer = setInterval(() => {
      const s = $('rSlider');
      if (Number(s.value) >= Number(s.max)) return stopPlay();
      s.value = String(Number(s.value) + 1);
      renderReplay();
    }, 400);
  });

  // ---------- controls ----------

  $('search').addEventListener('input', renderResults);
  $('search').addEventListener('keydown', e => {
    if (e.key === 'Enter') $('results').querySelector('button')?.click();
  });
  $('sideFilter').addEventListener('change', e => {
    ui.side = e.target.value;
    ui.ticks = 0;
    tick();
  });
  $('startStop').addEventListener('click', () => {
    ui.running = !ui.running;
    $('startStop').textContent = ui.running ? 'Stop monitoring' : 'Start monitoring';
    if (ui.running) return tick();
    clearTimeout(ui.timer);
    // a frozen screen must not look live
    setMode({ mode: 'OFFLINE', text: 'Monitoring stopped: the screen is frozen. The app’s feed and alerts keep running.' });
    $('quote').className = 'tiles old';
    for (const tr of $('watch').children) tr.classList.add('old');
    $('refresh').textContent = `Stopped; last update ${clock(ui.lastOk)}`;
    return undefined;
  });
  for (const b of document.querySelectorAll('[data-tf]')) {
    b.classList.toggle('on', Number(b.dataset.tf) === ui.tf);
    b.addEventListener('click', () => {
      ui.tf = Number(b.dataset.tf);
      for (const o of document.querySelectorAll('[data-tf]')) o.classList.toggle('on', o === b);
      ui.candles = [];
      chart.offset = 0;
      persist();
      tick();
    });
  }
  $('latest').addEventListener('click', () => chart.latest());
  for (const b of document.querySelectorAll('[data-tab]')) {
    b.addEventListener('click', async () => {
      ui.tab = b.dataset.tab;
      for (const o of document.querySelectorAll('[data-tab]')) o.classList.toggle('on', o === b);
      $('tab-live').hidden = ui.tab !== 'live';
      $('tab-replay').hidden = ui.tab !== 'replay';
      stopPlay();
      if (ui.tab === 'replay') {
        setMode({ mode: 'REPLAY', text: '' });
        await loadUniverse();
        await loadSessions().catch(err => ($('rStatus').textContent = err.message));
      } else tick();
    });
  }

  loadUniverse().then(tick);
  setInterval(loadUniverse, 60000);
  window.__lab = { chart, ui };
})();
