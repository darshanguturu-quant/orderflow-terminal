'use strict';

/**
 * Smaller views of the dashboard state for the event stream (docs/EVENT_STREAM.md).
 *
 * - statusView: the few fields the bundled dashboard reads from a `state` event.
 * - diffState / applyPatch: field-level patches for consumers that keep a full copy. The stock
 *   lists are matched by symbol, so a tick sends the fields that moved, not every order block again.
 */

const LISTS = ['universe', 'topBull', 'topBear'];

function statusView(state) {
  const b = state.broker;
  return {
    sourceMode: state.sourceMode,
    marketProvider: state.marketProvider,
    lastPollAt: state.lastPollAt,
    nextPollAt: state.nextPollAt,
    pollCount: state.pollCount,
    broker: b
      ? {
          provider: b.provider,
          connected: b.connected,
          wsConnected: b.wsConnected,
          lastTickAt: b.lastTickAt,
          tokenExpired: b.tokenExpired,
        }
      : null,
  };
}

/** field -> [JSON text, value], leaving out what JSON would leave out */
function fields(obj) {
  const out = new Map();
  for (const [k, v] of Object.entries(obj)) {
    const json = JSON.stringify(v);
    if (json !== undefined) out.set(k, json);
  }
  return out;
}

const keyedBySymbol = list =>
  Array.isArray(list) && list.every(i => i && typeof i.symbol === 'string') && new Set(list.map(i => i.symbol)).size === list.length;

/** `set` (from `obj`) and `unset` that turn the fields `before` into `after`; null when equal. */
function fieldChanges(before, after, obj) {
  const set = {};
  const unset = [];
  let changed = false;
  for (const [k, json] of after) {
    if (before.get(k) !== json) {
      set[k] = obj[k];
      changed = true;
    }
  }
  for (const k of before.keys()) {
    if (!after.has(k)) {
      unset.push(k);
      changed = true;
    }
  }
  return changed ? { set, unset } : null;
}

/**
 * @param prev the `base` returned last time (null the first time)
 * @returns {{ base: object, patch: object|null }} patch is null when nothing changed
 */
function diffState(prev, state) {
  const base = { plain: new Map(), lists: new Map() };
  const plain = {};
  const lists = {};
  for (const [key, value] of Object.entries(state)) {
    if (LISTS.includes(key) && keyedBySymbol(value)) {
      const before = prev?.lists.get(key);
      const order = value.map(i => i.symbol);
      const orderText = order.join(',');
      const items = new Map();
      const changedItems = {};
      let changed = !before || before.orderText !== orderText;
      for (const item of value) {
        const after = fields(item);
        items.set(item.symbol, after);
        const d = fieldChanges(before?.items.get(item.symbol) || new Map(), after, item);
        if (d) {
          changedItems[item.symbol] = d;
          changed = true;
        }
      }
      base.lists.set(key, { orderText, items });
      if (changed) {
        lists[key] = { items: changedItems };
        if (!before || before.orderText !== orderText) lists[key].order = order;
      }
    } else {
      const json = JSON.stringify(value);
      if (json === undefined) continue;
      base.plain.set(key, json);
      if (prev?.plain.get(key) !== json) plain[key] = value;
    }
  }
  const unset = prev
    ? [...prev.plain.keys(), ...prev.lists.keys()].filter(k => !base.plain.has(k) && !base.lists.has(k))
    : [];
  const patch = {};
  if (Object.keys(plain).length) patch.set = plain;
  if (unset.length) patch.unset = unset;
  if (Object.keys(lists).length) patch.lists = lists;
  return { base, patch: Object.keys(patch).length ? patch : null };
}

/** The consumer's side of diffState: a new state object; `state` is not modified. */
function applyPatch(state, patch) {
  const next = { ...state, ...patch.set };
  for (const k of patch.unset || []) delete next[k];
  for (const [key, change] of Object.entries(patch.lists || {})) {
    const bySymbol = new Map((state[key] || []).map(i => [i.symbol, i]));
    const order = change.order || (state[key] || []).map(i => i.symbol);
    next[key] = order.map(sym => {
      const d = change.items[sym];
      if (!d) return bySymbol.get(sym);
      const item = { ...bySymbol.get(sym), ...d.set };
      for (const k of d.unset) delete item[k];
      return item;
    });
  }
  return next;
}

module.exports = { statusView, diffState, applyPatch };
