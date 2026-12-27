'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { getFontsBundleCss } = require('./fonts-bundle');
const { statusView, diffState } = require('./state-delta');
const { mountLabRoutes } = require('./lab-routes');
const {
  getOrderBlockCssBundle,
  getOrderBlockLightCss,
  getOrderBlockJsBundle,
} = require('../client/orderblock');

const PUBLIC_DIR = path.join(__dirname, 'public');
const CLIENT_SETTINGS_DIR = path.resolve(__dirname, '../client/settings');
const NODE_MODULES_DIR = path.join(process.cwd(), 'node_modules');

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isAllowedLocalHost(hostHeader, boundPort) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  if (boundPort) {
    if (raw === `localhost:${boundPort}` || raw === `127.0.0.1:${boundPort}` || raw === `[::1]:${boundPort}`) {
      return true;
    }
    if (Number(boundPort) === 80 && (raw === 'localhost' || raw === '127.0.0.1' || raw === '[::1]')) {
      return true;
    }
    return false;
  }
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(raw);
}

// a client this far behind on the event stream is dropped (it reconnects and gets fresh state)
const SSE_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/**
 * Browsers send Origin on cross-site POSTs, and a form or no-cors fetch needs no preflight, so
 * without this any web page could disconnect the broker or switch provider on this server.
 * Requests with neither header (curl, scripts) are not from a browser page.
 */
function isCrossSiteRequest(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return true;
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  return String(origin).toLowerCase() !== `http://${String(req.headers.host).toLowerCase()}`;
}

function createDashboardServer(appController) {
  // response -> what it asked for: 'full' (default), 'status' (?view=status) or 'delta' (?v=2)
  const sseClients = new Map();
  // what the delta clients currently hold
  let deltaBase = null;
  let deltaSeq = 0;

  const sseMessage = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  function send(client, msg) {
    try {
      if (client.writableLength > SSE_MAX_BUFFERED_BYTES) {
        sseClients.delete(client);
        client.destroy();
        return;
      }
      client.write(msg);
    } catch {
      sseClients.delete(client);
    }
  }

  const clientsOf = (...modes) => [...sseClients].filter(([, mode]) => modes.includes(mode)).map(([client]) => client);

  /** Move the delta baseline to `state` and send what changed to the clients already on it. */
  function publishDelta(state) {
    const { base, patch } = diffState(deltaBase, state);
    deltaBase = base;
    if (!patch) return;
    deltaSeq += 1;
    const clients = clientsOf('delta');
    if (!clients.length) return;
    const msg = sseMessage('patch', { seq: deltaSeq, ...patch });
    for (const client of clients) send(client, msg);
  }

  // each form is built only when a client of that kind is connected
  function broadcast(event, data) {
    if (sseClients.size === 0) return;
    if (event === 'state') {
      const full = clientsOf('full');
      if (full.length) {
        const msg = sseMessage(event, data);
        for (const client of full) send(client, msg);
      }
      const status = clientsOf('status');
      if (status.length) {
        const msg = sseMessage(event, statusView(data));
        for (const client of status) send(client, msg);
      }
      if (clientsOf('delta').length) publishDelta(data);
      return;
    }
    // a status client has no use for the list of ticked symbols
    const clients = event === 'upstox_tick' ? clientsOf('full', 'delta') : [...sseClients.keys()];
    if (!clients.length) return;
    const msg = sseMessage(event, data);
    for (const client of clients) send(client, msg);
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', 'strong');

  const server = http.createServer(app);

  // Reject DNS-rebinding requests whose Host header is not localhost:<port> or 127.0.0.1:<port>
  app.use((req, res, next) => {
    const boundPort = server.address()?.port;
    if (!isAllowedLocalHost(req.headers.host, boundPort)) {
      return res.status(403).json({ error: 'Forbidden: invalid Host header' });
    }
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'SAMEORIGIN');
    res.set('Referrer-Policy', 'no-referrer');
    if (req.method !== 'GET' && req.method !== 'HEAD' && isCrossSiteRequest(req)) {
      return res.status(403).json({ error: 'Forbidden: cross-site request' });
    }
    return next();
  });

  // Gzip / Deflate compression for all HTML, CSS, JS, fonts, and API JSON (skip SSE stream)
  app.use(
    compression({
      threshold: 512,
      filter: (req, res) => {
        if (req.path === '/api/events') return false;
        return compression.filter(req, res);
      },
    })
  );

  app.use(express.json({ limit: '1mb' }));

  // Handle malformed JSON payloads cleanly
  app.use((err, _req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return next(err);
  });

  // Helper to wrap async handlers cleanly
  const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // SSE endpoint (real-time push)
  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    const state = appController.getPublicState();
    let mode = 'full';
    if (req.query.v === '2') {
      mode = 'delta';
      publishDelta(state); // bring the others up to date, so everyone shares one baseline
      res.write(sseMessage('snapshot', { seq: deltaSeq, state }));
    } else if (req.query.view === 'status') {
      mode = 'status';
      res.write(sseMessage('state', statusView(state)));
    } else {
      res.write(sseMessage('state', state));
    }
    sseClients.set(res, mode);
    req.on('close', () => {
      sseClients.delete(res);
      if (!clientsOf('delta').length) deltaBase = null; // do not hold a copy for nobody
    });
  });

  // Liveness and diagnostics: no tokens, keys or account details
  app.get('/api/health', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, ...appController.getHealth?.(), sseClients: sseClients.size });
  });

  // Full dashboard state
  app.get('/api/state', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(appController.getPublicState());
  });

  // Live Market Testing page and its read-only API (/live, /api/lab/*)
  mountLabRoutes(app, appController, { asyncHandler, publicDir: PUBLIC_DIR });

  // 5-Stage Visual Funnel Live Snapshot (/api/ob/live/snapshot)
  app.get(
    ['/api/ob/live/snapshot', '/api/ob/sample/snapshot'],
    asyncHandler(async (req, res) => {
      const sector = String(req.query.sector || 'ALL');
      const side = String(req.query.side || 'ALL');
      const sort = String(req.query.sort || 'MAX_GAINS');
      const snap = await appController.getOrderBlockFunnelSnapshot({ sector, side, sort });
      res.set('Cache-Control', 'private, no-cache');
      res.json(snap);
    })
  );

  // Stock detail (candles + OBs + depth + profile)
  app.get(
    '/api/stock/:symbol',
    asyncHandler(async (req, res) => {
      // Express has already decoded the parameter; decoding again threw on a literal "%"
      const symbol = String(req.params.symbol).toUpperCase();
      const detail = await appController.getStockDetail(symbol);
      if (!detail) {
        return res.status(404).json({ error: `Stock ${symbol} not found in current snapshot` });
      }
      res.set('Cache-Control', 'no-store');
      res.json(detail);
    })
  );

  // Trigger immediate poll or demo replay
  app.post(
    '/api/poll',
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const result = await appController.runPollCycle({
        forceDemo: Boolean(body.demo),
        manual: true,
      });
      res.json({ ok: true, ...result, state: appController.getPublicState() });
    })
  );

  // Update settings
  app.post('/api/settings', (req, res) => {
    try {
      const updated = appController.updateConfig(req.body || {});
      res.json({ ok: true, config: updated });
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 500;
      res.status(status).json({ ok: false, error: err?.message || 'Failed to save settings' });
    }
  });

  // Upstox OAuth2 & Real-time Feed Endpoints
  app.get('/api/upstox/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, status: appController.getUpstoxStatus() });
  });

  app.post('/api/upstox/config', (req, res) => {
    const body = req.body || {};
    const out = appController.updateUpstoxConfig(body);
    res.json(out);
  });

  app.post(
    '/api/upstox/token',
    asyncHandler(async (req, res) => {
      try {
        const token = req.body?.token ?? req.body?.accessToken ?? '';
        const out = await appController.saveUpstoxAccessToken(token);
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({ ok: false, error: err?.message || 'Failed to save Upstox token' });
      }
    })
  );

  app.get('/api/upstox/login', (_req, res) => {
    try {
      const url = appController.upstox.getAuthUrl();
      res.redirect(302, url);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get(
    '/api/upstox/callback',
    asyncHandler(async (req, res) => {
      const { code, error, error_description: errorDesc } = req.query;
      if (error) {
        return res
          .status(400)
          .send(
            `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:sans-serif;padding:40px">` +
              `<h2 style="color:#FF3B5C">Upstox Authorization Failed</h2>` +
              `<p>${escapeHtml(errorDesc || error)}</p>` +
              `<a href="/" style="color:#19E58C">Return to Terminal</a></body>`
          );
      }
      if (!code) {
        return res.status(400).send('Missing Upstox authorization code.');
      }
      const { profile } = await appController.completeUpstoxOAuth(String(code));
      res.send(
        `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:-apple-system,sans-serif;padding:40px">` +
          `<h2 style="color:#19E58C">Upstox Real-Time Feed Connected</h2>` +
          `<p>Signed in as <strong>${escapeHtml(profile.user_name || profile.user_id || 'Upstox User')}</strong>.</p>` +
          `<p>Live quotes &amp; WebSocket V3 feed are now active on your local terminal.</p>` +
          `<div style="margin-top:20px;display:flex;gap:12px">` +
            `<a href="/app/orderblock" style="padding:10px 16px;background:#19E58C;color:#04060A;font-weight:700;border-radius:8px;text-decoration:none">Open Order Block Terminal</a>` +
          `</div>` +
          `<script>setTimeout(function(){ window.location.href = '/app/orderblock'; }, 1600);</script>` +
        `</body>`
      );
    })
  );

  app.post('/api/upstox/disconnect', (_req, res) => {
    const status = appController.disconnectUpstox();
    res.json({ ok: true, status });
  });

  // Market Data Provider Switch & Zerodha Kite MCP Endpoints
  app.post('/api/provider', (req, res) => {
    const provider = req.body?.provider ?? req.body?.marketProvider ?? 'upstox';
    // from the Settings page, only switch to a broker that is connected: switching to one that
    // is not would cut off market data, and the choice is saved to .env for the next start
    const out = appController.setMarketProvider(provider, { requireConnected: true });
    res.status(out.ok === false ? 400 : 200).json(out);
  });

  app.get('/api/zerodha/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      marketProvider: appController.marketProvider,
      status: appController.getZerodhaMcpStatus(),
    });
  });

  app.post('/api/zerodha/config', (req, res) => {
    const body = req.body || {};
    if ('mcpCommand' in body || 'mcpArgs' in body) {
      return res.status(400).json({
        ok: false,
        error: 'mcpCommand and mcpArgs can only be configured via environment variables (.env)',
      });
    }
    let cleanMcpUrl;
    if (body.mcpUrl !== undefined && String(body.mcpUrl).trim()) {
      const rawUrl = String(body.mcpUrl).trim();
      if (/[\r\n\0\u2028\u2029]/.test(rawUrl)) {
        return res.status(400).json({ ok: false, error: 'ZERODHA_MCP_URL must be a single line' });
      }
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return res.status(400).json({ ok: false, error: 'mcpUrl must use http: or https:' });
        }
        cleanMcpUrl = parsed.href;
      } catch {
        return res.status(400).json({ ok: false, error: 'Invalid mcpUrl' });
      }
    }
    const allowedTransport =
      body.mcpTransport !== undefined ? String(body.mcpTransport).trim().toLowerCase() : undefined;
    if (allowedTransport !== undefined && !['auto', 'http', 'sse'].includes(allowedTransport)) {
      return res.status(400).json({ ok: false, error: 'mcpTransport must be auto, http, or sse' });
    }
    try {
      const out = appController.updateZerodhaMcpConfig({
        mcpUrl: cleanMcpUrl,
        mcpTransport: allowedTransport,
        apiKey: body.apiKey,
        apiSecret: body.apiSecret,
        accessToken: body.accessToken,
        pollIntervalMs: body.pollIntervalMs,
        activate: body.activate,
      });
      return res.json(out);
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
      return res.status(status).json({ ok: false, error: err?.message || 'Invalid Zerodha MCP config' });
    }
  });

  app.post(
    '/api/zerodha/login',
    asyncHandler(async (req, res) => {
      try {
        const host = req.get?.('host');
        const proto = req.protocol || 'http';
        const redirectUri = host ? `${proto}://${host}/api/zerodha/callback` : undefined;
        const out = await appController.initiateZerodhaMcpLogin(redirectUri);
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({
          ok: false,
          error: err?.message || 'Failed to initiate Zerodha MCP login',
          loginUrl: err?.loginUrl || undefined,
        });
      }
    })
  );

  app.get(
    '/api/zerodha/callback',
    asyncHandler(async (req, res) => {
      const { code, state, error, error_description: errorDesc } = req.query;
      if (error) {
        return res
          .status(400)
          .send(
            `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:sans-serif;padding:40px">` +
              `<h2 style="color:#FF3B5C">Zerodha Kite MCP Authorization Failed</h2>` +
              `<p>${escapeHtml(errorDesc || error)}</p>` +
              `<a href="/app/settings" style="color:#19E58C">Return to Settings</a></body>`
          );
      }
      if (!code) {
        return res.status(400).send('Missing Zerodha MCP authorization code.');
      }
      const { profile } = await appController.completeZerodhaMcpOAuth(String(code), state ? String(state) : '');
      const who = escapeHtml(profile?.user_name || profile?.user_id || 'Zerodha User');
      res.send(
        `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:-apple-system,sans-serif;padding:40px">` +
          `<h2 style="color:#19E58C">Zerodha Kite MCP Connected</h2>` +
          `<p>Signed in as <strong>${who}</strong>.</p>` +
          `<p>Live quotes, historical candles &amp; MCP polling are now active on your local terminal.</p>` +
          `<div style="margin-top:20px;display:flex;gap:12px">` +
            `<a href="/app/orderblock" style="padding:10px 16px;background:#19E58C;color:#04060A;font-weight:700;border-radius:8px;text-decoration:none">Open Order Block Terminal</a>` +
            `<a href="/app/settings" style="padding:10px 16px;border:1px solid #2A3444;color:#EEF3FA;border-radius:8px;text-decoration:none">Back to Settings</a>` +
          `</div>` +
          `<script>setTimeout(function(){ window.location.href = '/app/orderblock'; }, 1600);</script>` +
        `</body>`
      );
    })
  );

  app.post(
    '/api/zerodha/token',
    asyncHandler(async (req, res) => {
      try {
        const token = req.body?.token ?? req.body?.accessToken ?? '';
        const activate = req.body?.activate !== undefined ? Boolean(req.body.activate) : true;
        const out = await appController.verifyAndSaveZerodhaMcpSession(token, { activate });
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({
          ok: false,
          error: err?.message || 'Failed to verify Zerodha MCP session',
          loginUrl: err?.loginUrl || undefined,
        });
      }
    })
  );

  app.post('/api/zerodha/disconnect', (_req, res) => {
    const status = appController.disconnectZerodhaMcp();
    res.json({ ok: true, status });
  });

  // Local npm-installed vendor assets (immutable aggressive caching)
  const vendorCacheOpts = { maxAge: '365d', immutable: true };
  app.get('/vendor/fonts.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(getFontsBundleCss());
  });
  app.use('/vendor/fonts', express.static(path.join(NODE_MODULES_DIR, '@fontsource'), vendorCacheOpts));
  app.get('/vendor/gsap.min.js', (_req, res) => {
    res.sendFile(path.join(NODE_MODULES_DIR, 'gsap/dist/gsap.min.js'), vendorCacheOpts);
  });

  // Modular OrderBlock & Settings client bundles (ETag revalidated)
  app.get('/static/ob/orderblock.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockCssBundle());
  });
  app.get('/static/ob/orderblock-light.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockLightCss());
  });
  app.get('/static/ob/orderblock.js', (_req, res) => {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockJsBundle());
  });
  app.get('/static/settings/settings.css', (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings.css'));
  });
  app.get(['/settings.js', '/static/settings/settings-controller.js'], (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings-controller.js'));
  });
  app.get('/market-hours.js', (_req, res) => {
    const { NSE_EXTRA_HOLIDAYS: extra, NSE_CANCELLED_HOLIDAYS: cancelled } = process.env;
    const file = path.resolve(__dirname, '../market/hours.js');
    if (!extra && !cancelled) return res.sendFile(file);
    // the page must agree with the server on which days are closed
    const args = JSON.stringify({ extra, cancelled }).replace(/</g, '\\u003c');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    return res.type('application/javascript').send(`${fs.readFileSync(file, 'utf8')}\n;globalThis.NSEMarketHours.applyHolidayOverrides(${args});\n`);
  });

  // Order Block Terminal & dedicated Settings page
  app.get(['/', '/app', '/app/orderblock'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'orderblock.html'));
  });
  // Alert outcome / edge report (forward returns, MFE/MAE, T1-vs-stop by signal group)
  app.get('/api/edge-report', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(
      appController.getEdgeReport({
        days: req.query.days,
        includeDemo: String(req.query.demo || '') === '1',
      })
    );
  });

  // Week-by-week edge of each order-block rule, from the backtest (refreshed after each session)
  app.get('/api/edge/ob-rules', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const t = appController.getObRuleTrend?.();
    res.json(t ? { ok: true, ...t } : { ok: false, error: 'No rule trend yet: run npm run backtest:trend' });
  });

  app.get(['/edge', '/app/edge'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'edge.html'));
  });

  app.get(['/settings', '/app/settings'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'settings.html'));
  });

  // Static assets from src/server/public
  app.use(
    express.static(PUBLIC_DIR, {
      etag: true,
      maxAge: 0,
    })
  );

  // 404 fallback
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Central error handler
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message || 'Internal Server Error' });
  });

  return { server, broadcast, clientCount: () => sseClients.size };
}

module.exports = { createDashboardServer };
