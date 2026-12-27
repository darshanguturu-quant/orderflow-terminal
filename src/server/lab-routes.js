'use strict';

const path = require('node:path');
const lab = require('../service/lab');
const labReplay = require('../service/lab-replay');

const MAX_SYMBOLS = 100;
const SYMBOL_RE = /^[A-Z0-9&-]{1,30}$/;

const parseSymbols = raw => [...new Set(String(raw || '').split(',').map(s => s.trim().toUpperCase()).filter(s => SYMBOL_RE.test(s)))].slice(0, MAX_SYMBOLS);

/** The Live Market Testing page and its API. Every route is a GET that changes nothing. */
function mountLabRoutes(app, svc, { asyncHandler, publicDir }) {
  const noStore = (res, body) => {
    res.set('Cache-Control', 'no-store');
    res.json(body);
  };
  app.get(['/live', '/app/live'], (_req, res) => res.sendFile(path.join(publicDir, 'live.html')));

  app.get('/api/lab/universe', (_req, res) => noStore(res, { mode: lab.labMode(svc), stocks: lab.universe(svc) }));
  app.get('/api/lab/snapshot', (req, res) => noStore(res, lab.snapshot(svc, parseSymbols(req.query.symbols))));
  app.get('/api/lab/stock/:symbol', (req, res) => {
    const tf = lab.TIMEFRAMES.includes(Number(req.query.tf)) ? Number(req.query.tf) : 3;
    const detail = lab.stockDetail(svc, String(req.params.symbol).toUpperCase(), { tf, since: Number(req.query.since) || 0 });
    if (!detail) return res.status(404).json({ error: 'Stock not in the current list' });
    return noStore(res, detail);
  });
  app.get('/api/lab/alerts', (req, res) => {
    const side = ['BULL', 'BEAR'].includes(req.query.side) ? req.query.side : null;
    // sample-data alerts are never listed beside real ones
    noStore(res, { alerts: svc.store.listLabAlerts({ symbols: parseSymbols(req.query.symbols), side, excludeDemo: !lab.isDemo(svc) }) });
  });
  app.get('/api/lab/replay/sessions', (_req, res) => noStore(res, { sessions: labReplay.sessions(svc) }));
  app.get(
    '/api/lab/replay',
    asyncHandler(async (req, res) => {
      noStore(res, await labReplay.replay(svc, String(req.query.symbol || '').toUpperCase(), String(req.query.day || '')));
    })
  );
}

module.exports = { mountLabRoutes, MAX_SYMBOLS };
