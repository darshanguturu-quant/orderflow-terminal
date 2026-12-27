# Security audit

Threat model: a single user's local research tool bound to `127.0.0.1`, holding broker tokens. The
realistic attackers are web pages the user visits, hostile data from a feed, and vulnerable
dependencies. No penetration testing against live providers was done.

## Fixed

| Finding | Fix | Test |
| :--- | :--- | :--- |
| **Cross-site request forgery.** `POST /api/upstox/disconnect`, `/api/zerodha/disconnect`, `/api/provider`, `/api/poll` and others worked without a body, and the Host check does not stop a cross-site form post | Non-GET requests with a foreign `Origin` or `Sec-Fetch-Site: cross-site` get 403; requests with neither (curl, scripts) still work | yes |
| **Markup injection from the Tredye feed** into the dashboard, which could then call the settings API | `<`, `>`, `"` and backtick are removed from every string the Tredye client reads | yes |
| Missing defensive headers | `nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer` (keeps OAuth codes out of referrers) | yes |
| Unbounded buffering for a stalled event-stream client | Dropped after 8 MB | yes |
| `ws` memory-exhaustion advisory (high) | 8.22.x → 8.23.4; `npm audit` now reports 0 | existing suite |

## Checked, no change needed

- DNS rebinding: Host header is restricted to the bound port on localhost.
- `.env` writes reject line breaks and odd key names, and do not echo values.
- MCP stdio command and arguments can only come from the environment, not the API.
- SQL uses bound parameters; the only interpolated text is fixed column lists.
- OAuth callback pages escape what they display. Zerodha verifies `state` and uses PKCE.
- Token files and `.env` are git-ignored and written with mode `0600`.
- JSON bodies are limited to 1 MB.
- `/api/health` contains no tokens, keys or account details (tested).

## Remaining

| Item | Risk | Note |
| :--- | :--- | :--- |
| Upstox OAuth `state` is a fixed string and is not verified | Low | Exploiting it needs a code issued for the user's own API key |
| Tokens are stored as plain text on disk | Low–medium | Mode `0600` has little effect on Windows |
| `/api/state` includes the broker account name, email and a shortened API key | Low | Readable by any local process, as is the whole API, which has no authentication |
| No Content-Security-Policy | Low | Pages use inline scripts, so a useful policy needs refactoring |
| Frontend does not escape names at each `innerHTML` site | Low | Covered for Tredye data at ingestion; broker instrument names are not sanitized |
| The error handler returns internal error messages | Low | Local use only |
