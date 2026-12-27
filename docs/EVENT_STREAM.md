# Event stream (`GET /api/events`)

Server-Sent Events. The default is unchanged; the two smaller forms are opt-in.

| URL | First event | Later | For |
| :--- | :--- | :--- | :--- |
| `/api/events` | `state` (full) | `state`, `alert`, `upstox_tick` | existing consumers |
| `/api/events?view=status` | `state` (status fields) | `state`, `alert` | the bundled dashboard |
| `/api/events?v=2` | `snapshot` `{ seq, state }` | `patch`, `alert`, `upstox_tick` | consumers that keep a full copy |

Status fields: `sourceMode`, `marketProvider`, `lastPollAt`, `nextPollAt`, `pollCount` and
`broker { provider, connected, wsConnected, lastTickAt, tokenExpired }`.

A server without these options ignores the query and sends the full state, which the bundled page
also understands.

## Patches

```json
{ "seq": 8,
  "set": { "lastPollAt": 1798000000000 },
  "unset": ["lastError"],
  "lists": { "universe": { "order": ["B", "A"], "items": { "A": { "set": { "ltp": 101 }, "unset": [] } } } } }
```

- `universe`, `topBull` and `topBear` are matched by `symbol`. `order` is sent only when membership or
  order changes; a symbol missing from it has left the list.
- A changed field is sent whole (for example all of `allOBs`).
- `seq` rises by one per patch. On a gap, reconnect to get a new snapshot. `EventSource` does this by
  itself after a dropped connection.
- [`applyPatch`](../src/server/state-delta.js) is the reference implementation.

## Sizes

On the 218-stock synthetic benchmark: full event 773 KB, status event 210 bytes, patch after a tick
batch 1.8 KB (20 stocks moved) or 15.9 KB (all moved). Real patches depend on how much changes; a poll
that reorders the lists or changes order blocks sends more. The stream is not compressed.

The dashboard also re-fetches `/api/ob/live/snapshot` after updates (about 111 KB gzipped in the
benchmark). That request is unchanged and is now the larger part of its traffic.
