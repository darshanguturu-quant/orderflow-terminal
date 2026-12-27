'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

class FlowStore {
  constructor(dbPath) {
    const resolved = dbPath || path.join(process.cwd(), 'data', 'tredye-alerts.db');
    if (resolved !== ':memory:') {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.db = new DatabaseSync(resolved);
    this.statements = new Map();
    this.initSchema();
  }

  /** Prepared once per distinct SQL text (all of it is fixed text with bound parameters). */
  prepare(sql) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  /** Runs `fn` as one commit (rolled back if it throws). Not re-entrant. */
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        type TEXT NOT NULL,
        priority TEXT NOT NULL,
        side TEXT NOT NULL,
        action TEXT,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        ltp REAL,
        chg_pct REAL,
        agree INTEGER,
        total_checks INTEGER,
        strength_score REAL,
        ob_bot REAL,
        ob_top REAL,
        ob_dist_pct REAL,
        ob_str REAL,
        ob_status TEXT,
        invalidation REAL,
        target1 REAL,
        target2 REAL,
        reviewed INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_alerts_symbol_type ON alerts(symbol, type, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_alerts_created_at ON alerts(created_at DESC);

      CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        expected_side TEXT,
        ob_bot REAL,
        ob_top REAL,
        note TEXT,
        due_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        created_at INTEGER NOT NULL,
        fired_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_reminders_status_due ON reminders(status, due_at ASC);

      CREATE TABLE IF NOT EXISTS snoozes (
        symbol TEXT PRIMARY KEY,
        until_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tracker_positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL UNIQUE,
        mode TEXT NOT NULL DEFAULT 'SELL_WATCH',
        entry_price REAL,
        target_price REAL,
        stop_price REAL,
        qty REAL,
        notes TEXT,
        last_verdict TEXT,
        last_alert_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tracker_mode ON tracker_positions(mode, updated_at DESC);

      CREATE TABLE IF NOT EXISTS journal_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL DEFAULT 'LONG',
        status TEXT NOT NULL DEFAULT 'OPEN',
        qty REAL NOT NULL DEFAULT 1,
        entry_price REAL NOT NULL,
        exit_price REAL,
        stop_price REAL,
        target_price REAL,
        ob_zone TEXT,
        setup_type TEXT,
        thesis TEXT,
        lessons TEXT,
        rating INTEGER DEFAULT 5,
        entry_at INTEGER NOT NULL,
        closed_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_journal_status ON journal_entries(status, entry_at DESC);

      CREATE TABLE IF NOT EXISTS alert_outcomes (
        alert_id INTEGER PRIMARY KEY,
        symbol TEXT NOT NULL,
        type TEXT,
        side TEXT NOT NULL,
        dir INTEGER NOT NULL,
        entry_price REAL NOT NULL,
        stop_price REAL,
        t1_price REAL,
        t2_price REAL,
        created_at INTEGER NOT NULL,
        session_date TEXT NOT NULL,
        source_mode TEXT,
        status TEXT NOT NULL DEFAULT 'TRACKING',
        ret_5m REAL,
        ret_15m REAL,
        ret_30m REAL,
        ret_60m REAL,
        ret_close REAL,
        mfe_pct REAL,
        mae_pct REAL,
        stop_hit_at INTEGER,
        t1_hit_at INTEGER,
        t2_hit_at INTEGER,
        first_hit TEXT,
        last_price REAL,
        last_seen_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_outcomes_status ON alert_outcomes(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_outcomes_created ON alert_outcomes(created_at DESC);

      -- One row per live in-session poll: every stock's flow state at that moment, so flow +
      -- order-block setups can be backtested later. data = JSON array of
      -- FlowStore.FLOW_SNAPSHOT_FIELDS tuples (compact: ~9 KB per poll for 218 stocks).
      CREATE TABLE IF NOT EXISTS flow_snapshots (
        ts INTEGER PRIMARY KEY,
        session_date TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_flow_snapshots_date ON flow_snapshots(session_date);

      -- what an alert was raised on (setup score, rule conditions, feed freshness), for the Live Lab
      CREATE TABLE IF NOT EXISTS alert_context (
        alert_id INTEGER PRIMARY KEY,
        data TEXT NOT NULL
      );
    `);

    // Additive migrations for older databases
    const alertCols = new Set(this.db.prepare('PRAGMA table_info(alerts)').all().map(c => c.name));
    if (!alertCols.has('sector')) this.db.exec('ALTER TABLE alerts ADD COLUMN sector TEXT');
    if (!alertCols.has('source_mode')) this.db.exec('ALTER TABLE alerts ADD COLUMN source_mode TEXT');
  }

  insertAlert(alert) {
    const stmt = this.prepare(`
      INSERT INTO alerts (
        symbol, type, priority, side, action, title, message,
        ltp, chg_pct, agree, total_checks, strength_score,
        ob_bot, ob_top, ob_dist_pct, ob_str, ob_status,
        invalidation, target1, target2, reviewed, created_at,
        sector, source_mode
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, 0, ?,
        ?, ?
      )
    `);
    const res = stmt.run(
      alert.symbol,
      alert.type,
      alert.priority || 'NORMAL',
      alert.side || 'FLAT',
      alert.action || null,
      alert.title,
      alert.message,
      alert.ltp ?? null,
      alert.chgPct ?? null,
      alert.agree ?? null,
      alert.totalChecks ?? null,
      alert.strengthScore ?? null,
      alert.obBot ?? null,
      alert.obTop ?? null,
      alert.obDistPct ?? null,
      alert.obStr ?? null,
      alert.obStatus ?? null,
      alert.invalidation ?? null,
      alert.target1 ?? null,
      alert.target2 ?? null,
      alert.createdAt || Date.now(),
      alert.sector ?? null,
      alert.sourceMode ?? null
    );
    return Number(res.lastInsertRowid);
  }

  insertAlertContext(alertId, context) {
    this.prepare('INSERT OR REPLACE INTO alert_context (alert_id, data) VALUES (?, ?)').run(alertId, JSON.stringify(context));
  }

  /** Alerts with their context and outcome, newest first; optional symbol, side and time filters. */
  listLabAlerts({ symbols = [], side = null, from = 0, to = Number.MAX_SAFE_INTEGER, limit = 200, excludeDemo = false } = {}) {
    const where = ['a.created_at >= ?', 'a.created_at < ?'];
    const args = [from, to];
    if (excludeDemo) where.push("COALESCE(a.source_mode, '') NOT LIKE 'DEMO%'");
    if (symbols.length) {
      where.push(`a.symbol IN (${symbols.map(() => '?').join(', ')})`);
      args.push(...symbols);
    }
    if (side) {
      where.push('a.side = ?');
      args.push(side);
    }
    // the SQL varies with the number of symbols, so it is not kept in the statement cache
    return this.db
      .prepare(`SELECT a.*, c.data AS context, o.ret_5m, o.ret_15m, o.ret_30m, o.first_hit, o.status AS outcome_status
        FROM alerts a LEFT JOIN alert_context c ON c.alert_id = a.id LEFT JOIN alert_outcomes o ON o.alert_id = a.id
        WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC LIMIT ?`)
      .all(...args, limit)
      .map(r => ({ ...r, context: r.context ? JSON.parse(r.context) : null }));
  }

  /** One stock's recorded flow state at each live poll of a session. */
  listFlowSnapshots(sessionDate, symbol) {
    const fields = FlowStore.FLOW_SNAPSHOT_FIELDS;
    const out = [];
    for (const row of this.prepare('SELECT ts, data FROM flow_snapshots WHERE session_date = ? ORDER BY ts').all(sessionDate)) {
      const hit = JSON.parse(row.data).find(t => t[0] === symbol);
      if (hit) out.push({ ts: row.ts, ...Object.fromEntries(fields.map((f, i) => [f, hit[i]])) });
    }
    return out;
  }

  // ---------- Alert outcomes (forward returns / MFE / MAE / first hit) ----------

  static FLOW_SNAPSHOT_FIELDS = [
    'symbol', 'ltp', 'chgPct', 'vwap', 'buyPct', 'side', 'agree', 'checks', 'strength', 'rupeeFlowCr', 'imb',
  ];

  static OUTCOME_COLUMNS = [
    'alert_id', 'symbol', 'type', 'side', 'dir', 'entry_price', 'stop_price', 't1_price', 't2_price',
    'created_at', 'session_date', 'source_mode', 'status', 'ret_5m', 'ret_15m', 'ret_30m', 'ret_60m',
    'ret_close', 'mfe_pct', 'mae_pct', 'stop_hit_at', 't1_hit_at', 't2_hit_at', 'first_hit',
    'last_price', 'last_seen_at', 'updated_at',
  ];

  /**
   * @param {number} ts poll time (ms)
   * @param {string} sessionDate IST yyyy-mm-dd
   * @param {Array<Array>} rows tuples in FLOW_SNAPSHOT_FIELDS order
   * @param {number} keepDays rows older than this are pruned (default 60 ≈ 200 MB at 1 poll/min)
   */
  insertFlowSnapshot(ts, sessionDate, rows, keepDays = 60) {
    this
      .prepare('INSERT OR REPLACE INTO flow_snapshots (ts, session_date, data) VALUES (?, ?, ?)')
      .run(ts, sessionDate, JSON.stringify(rows));
    this.prepare('DELETE FROM flow_snapshots WHERE ts < ?').run(ts - keepDays * 86400000);
  }

  listFlowSnapshots(fromMs, toMs = Date.now()) {
    return this
      .prepare('SELECT ts, session_date, data FROM flow_snapshots WHERE ts >= ? AND ts <= ? ORDER BY ts')
      .all(fromMs, toMs)
      .map(r => ({
        ts: r.ts,
        sessionDate: r.session_date,
        stocks: JSON.parse(r.data).map(t => Object.fromEntries(FlowStore.FLOW_SNAPSHOT_FIELDS.map((f, i) => [f, t[i]]))),
      }));
  }

  insertOutcome(row) {
    const cols = FlowStore.OUTCOME_COLUMNS;
    this
      .prepare(`INSERT OR IGNORE INTO alert_outcomes (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...cols.map(c => (row[c] === undefined ? null : row[c])));
  }

  updateOutcome(row) {
    const cols = FlowStore.OUTCOME_COLUMNS.filter(c => c !== 'alert_id');
    this
      .prepare(`UPDATE alert_outcomes SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE alert_id = ?`)
      .run(...cols.map(c => (row[c] === undefined ? null : row[c])), row.alert_id);
  }

  listTrackingOutcomes() {
    return this
      .prepare(`SELECT * FROM alert_outcomes WHERE status = 'TRACKING' ORDER BY created_at ASC`)
      .all()
      .map(r => ({ ...r }));
  }

  /** Alerts joined with their outcomes since `sinceMs` (for the edge report). */
  listOutcomeRows(sinceMs = 0, { includeDemo = false } = {}) {
    const demoFilter = includeDemo ? '' : `AND (o.source_mode IS NULL OR o.source_mode NOT LIKE 'DEMO%')`;
    return this
      .prepare(`
        SELECT o.*, a.agree, a.total_checks, a.strength_score, a.ob_status, a.ob_dist_pct,
               a.ob_str, a.chg_pct, a.sector, a.title
        FROM alert_outcomes o
        JOIN alerts a ON a.id = o.alert_id
        WHERE o.created_at >= ? ${demoFilter}
        ORDER BY o.created_at DESC
      `)
      .all(sinceMs)
      .map(r => ({ ...r }));
  }

  getLastAlertTime(symbol, type) {
    const stmt = this.prepare(`
      SELECT created_at FROM alerts
      WHERE symbol = ? AND type = ?
      ORDER BY created_at DESC LIMIT 1
    `);
    const row = stmt.get(symbol, type);
    return row ? Number(row.created_at) : null;
  }

  listAlerts(limit = 60, includeReviewed = true) {
    const sql = includeReviewed
      ? `SELECT * FROM alerts ORDER BY created_at DESC LIMIT ?`
      : `SELECT * FROM alerts WHERE reviewed = 0 ORDER BY created_at DESC LIMIT ?`;
    const rows = this.prepare(sql).all(limit);
    return rows.map(r => ({
      id: r.id,
      symbol: r.symbol,
      type: r.type,
      priority: r.priority,
      side: r.side,
      action: r.action,
      title: r.title,
      message: r.message,
      ltp: r.ltp,
      chgPct: r.chg_pct,
      agree: r.agree,
      totalChecks: r.total_checks,
      strengthScore: r.strength_score,
      obBot: r.ob_bot,
      obTop: r.ob_top,
      obDistPct: r.ob_dist_pct,
      obStr: r.ob_str,
      obStatus: r.ob_status,
      invalidation: r.invalidation,
      target1: r.target1,
      target2: r.target2,
      reviewed: Boolean(r.reviewed),
      createdAt: r.created_at,
    }));
  }

  markAlertReviewed(id, reviewed = true) {
    this.prepare(`UPDATE alerts SET reviewed = ? WHERE id = ?`).run(reviewed ? 1 : 0, id);
  }

  markAllAlertsReviewed() {
    this.prepare(`UPDATE alerts SET reviewed = 1 WHERE reviewed = 0`).run();
  }

  addReminder({ symbol, expectedSide, obBot, obTop, note, minutes = 15, nowMs = Date.now() }) {
    const dueAt = nowMs + Math.max(1, Number(minutes)) * 60 * 1000;
    const stmt = this.prepare(`
      INSERT INTO reminders (symbol, expected_side, ob_bot, ob_top, note, due_at, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)
    `);
    const res = stmt.run(
      symbol.toUpperCase(),
      expectedSide || null,
      obBot ?? null,
      obTop ?? null,
      note || null,
      dueAt,
      nowMs
    );
    return {
      id: Number(res.lastInsertRowid),
      symbol: symbol.toUpperCase(),
      expectedSide: expectedSide || null,
      obBot: obBot ?? null,
      obTop: obTop ?? null,
      note: note || null,
      dueAt,
      status: 'PENDING',
      createdAt: nowMs,
    };
  }

  getDueReminders(nowMs = Date.now()) {
    const rows = this.prepare(`
      SELECT * FROM reminders
      WHERE status = 'PENDING' AND due_at <= ?
      ORDER BY due_at ASC
    `).all(nowMs);
    return rows.map(r => ({
      id: r.id,
      symbol: r.symbol,
      expectedSide: r.expected_side,
      obBot: r.ob_bot,
      obTop: r.ob_top,
      note: r.note,
      dueAt: r.due_at,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  listPendingReminders() {
    const rows = this.prepare(`
      SELECT * FROM reminders
      WHERE status = 'PENDING'
      ORDER BY due_at ASC
    `).all();
    return rows.map(r => ({
      id: r.id,
      symbol: r.symbol,
      expectedSide: r.expected_side,
      obBot: r.ob_bot,
      obTop: r.ob_top,
      note: r.note,
      dueAt: r.due_at,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  markReminderFired(id, nowMs = Date.now()) {
    this.prepare(`UPDATE reminders SET status = 'FIRED', fired_at = ? WHERE id = ?`).run(nowMs, id);
  }

  cancelReminder(id) {
    this.prepare(`UPDATE reminders SET status = 'CANCELLED' WHERE id = ?`).run(id);
  }

  snoozeSymbol(symbol, minutes = 30, nowMs = Date.now()) {
    const untilAt = nowMs + Math.max(1, Number(minutes)) * 60 * 1000;
    this.prepare(`
      INSERT INTO snoozes (symbol, until_at, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET until_at = excluded.until_at, created_at = excluded.created_at
    `).run(symbol.toUpperCase(), untilAt, nowMs);
    return { symbol: symbol.toUpperCase(), untilAt };
  }

  unsnoozeSymbol(symbol) {
    this.prepare(`DELETE FROM snoozes WHERE symbol = ?`).run(symbol.toUpperCase());
  }

  isSymbolSnoozed(symbol, nowMs = Date.now()) {
    const row = this.prepare(`SELECT until_at FROM snoozes WHERE symbol = ?`).get(symbol.toUpperCase());
    if (!row) return false;
    if (Number(row.until_at) <= nowMs) {
      this.unsnoozeSymbol(symbol);
      return false;
    }
    return true;
  }

  listActiveSnoozes(nowMs = Date.now()) {
    this.prepare(`DELETE FROM snoozes WHERE until_at <= ?`).run(nowMs);
    return this.prepare(`SELECT symbol, until_at AS untilAt, created_at AS createdAt FROM snoozes ORDER BY until_at ASC`).all();
  }

  getSavedSettings() {
    const row = this.prepare(`SELECT value FROM settings WHERE key = 'config'`).get();
    if (!row) return null;
    try {
      return JSON.parse(row.value);
    } catch {
      return null;
    }
  }

  saveSettings(configObj) {
    this.prepare(`
      INSERT INTO settings (key, value) VALUES ('config', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(configObj));
  }

  upsertTrackerItem({
    symbol,
    mode = 'SELL_WATCH',
    entryPrice = null,
    targetPrice = null,
    stopPrice = null,
    qty = null,
    notes = null,
    nowMs = Date.now(),
  }) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym) throw new Error('symbol is required');
    const cleanMode = mode === 'BUY_WATCH' ? 'BUY_WATCH' : 'SELL_WATCH';
    const numOrNull = v => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

    this.prepare(`
      INSERT INTO tracker_positions (
        symbol, mode, entry_price, target_price, stop_price, qty, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET
        mode = excluded.mode,
        entry_price = COALESCE(excluded.entry_price, tracker_positions.entry_price),
        target_price = excluded.target_price,
        stop_price = excluded.stop_price,
        qty = COALESCE(excluded.qty, tracker_positions.qty),
        notes = COALESCE(excluded.notes, tracker_positions.notes),
        updated_at = excluded.updated_at
    `).run(
      sym,
      cleanMode,
      numOrNull(entryPrice),
      numOrNull(targetPrice),
      numOrNull(stopPrice),
      numOrNull(qty),
      notes ? String(notes).trim() : null,
      nowMs,
      nowMs
    );

    return this.getTrackerItem(sym);
  }

  updateTrackerMode(symbol, mode, extra = {}, nowMs = Date.now()) {
    const sym = String(symbol || '').trim().toUpperCase();
    const cleanMode = mode === 'BUY_WATCH' ? 'BUY_WATCH' : 'SELL_WATCH';
    const existing = this.getTrackerItem(sym);
    if (!existing) {
      return this.upsertTrackerItem({ symbol: sym, mode: cleanMode, ...extra, nowMs });
    }
    const numOrNull = v => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));
    const entryPrice = extra.entryPrice !== undefined ? numOrNull(extra.entryPrice) : existing.entryPrice;
    const targetPrice = extra.targetPrice !== undefined ? numOrNull(extra.targetPrice) : existing.targetPrice;
    const stopPrice = extra.stopPrice !== undefined ? numOrNull(extra.stopPrice) : existing.stopPrice;
    const notes = extra.notes !== undefined ? (extra.notes ? String(extra.notes).trim() : null) : existing.notes;

    this.prepare(`
      UPDATE tracker_positions
      SET mode = ?, entry_price = ?, target_price = ?, stop_price = ?, notes = ?, updated_at = ?
      WHERE symbol = ?
    `).run(cleanMode, entryPrice, targetPrice, stopPrice, notes, nowMs, sym);

    return this.getTrackerItem(sym);
  }

  updateTrackerVerdict(symbol, verdict, alertFiredAt = null) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (alertFiredAt) {
      this.prepare(`UPDATE tracker_positions SET last_verdict = ?, last_alert_at = ? WHERE symbol = ?`).run(
        verdict,
        alertFiredAt,
        sym
      );
    } else {
      this.prepare(`UPDATE tracker_positions SET last_verdict = ? WHERE symbol = ?`).run(verdict, sym);
    }
  }

  removeTrackerItem(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    this.prepare(`DELETE FROM tracker_positions WHERE symbol = ?`).run(sym);
  }

  getTrackerItem(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    const r = this.prepare(`SELECT * FROM tracker_positions WHERE symbol = ?`).get(sym);
    if (!r) return null;
    return this._mapTrackerRow(r);
  }

  listTrackerItems() {
    const rows = this.prepare(`SELECT * FROM tracker_positions ORDER BY updated_at DESC`).all();
    return rows.map(r => this._mapTrackerRow(r));
  }

  _mapTrackerRow(r) {
    return {
      id: r.id,
      symbol: r.symbol,
      mode: r.mode,
      entryPrice: r.entry_price,
      targetPrice: r.target_price,
      stopPrice: r.stop_price,
      qty: r.qty,
      notes: r.notes,
      lastVerdict: r.last_verdict,
      lastAlertAt: r.last_alert_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  close() {
    this.statements.clear();
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}

module.exports = { FlowStore };

