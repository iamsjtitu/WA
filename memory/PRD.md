# wa.9x.design — Product Requirements Document

## Original Problem Statement
"kya hum 360messenger.com jaisa khud ka bana sakte hai?" — Build own WhatsApp messaging API platform under brand **wa.9x.design** for personal/reseller use.

## Architecture
- **Node.js Baileys microservice** (`/app/wa-service/`, port 3001) — auto-spawned, watchdog respawn, configurable WA_AUTH_DIR, **pairing-code support** via `requestPairingCode()`.
- **FastAPI backend** (`/app/backend/`, port 8001):
  - `server.py` — auth, sessions, messages, webhooks, plugins, scheduler
  - `billing.py` — plans + Stripe/Razorpay/PayPal subscriptions
  - `v2_compat.py` — legacy v2 API (Bearer auth, multipart, drop-in compatible)
  - `auth.py` / `wa_client.py` / `wa_supervisor.py`
- **React frontend** — Landing, Auth, Dashboard (Overview, Services, ServiceCreate, ServiceDetail, Send, Bulk, Logs, ApiDocs, Customers, Plans, Billing, Settings)

## Brand & Theme
- Display name: **wa.9x.design**
- Primary color: WhatsApp green `#1FA855`
- API key prefix: `wa9x_`
- Admin email: `admin@wa.9x.design` / `admin123`
- All references to "WapiHub" / "360messenger" purged from code & assets

## Implementation History

| Iter | Tests | Highlights |
|---|---|---|
| 1 | 29/29 | MVP — JWT auth, sessions, send/bulk text, public v1 API, landing |
| 2 | 46/46 | Inbound webhooks (HMAC), media upload + media_url, watchdog respawn |
| 3 | 72/72 | Webhook retry/auto-disable, inbound media download, CSV+templates, admin Plans CRUD, Stripe + Razorpay + PayPal billing |
| 4 | 94/94 | v2 API compat layer (sendMessage/sendGroup/status/sentMessages/receivedMessages/account), schedule/delay dispatcher (60s loop), per-session settings, ServiceDetail page, WHMCS+WooCommerce plugins |
| 5 | 110+1/111 | **Full rebrand to wa.9x.design** + **5-step ServiceCreate wizard** with Baileys phone-number pairing-code support, green theme, terminology refresh |
| 6 | — | Customer impersonation flow + admin credential change + Made-with-Emergent badge removal + VPS setup script |
| 7 | — | (Save to GitHub + handoff) |
| 8 | 18/18 + 72/72 reg | **Admin Auto-Update from GitHub**: `/api/admin/system/{status,log,update}` + `AdminSystem.jsx` page with live log tail, behind-count, defensive fetch, concurrent-update lock, fd leak fix |
| 9 | 14/14 (backend only) | **WhatsApp session 1-3 day disconnect fix**: proper Baileys `DisconnectReason` categorisation (TERMINAL vs IMMEDIATE_RECONNECT vs backoff), exponential backoff+jitter (3s→60s), MAX 20 attempts, old-sock cleanup with 100ms drain, 4-min presence keep-alive to prevent idle drops, retry counter reset on manual `POST /sessions/:id/start`. Plus **per-service API keys**, **v2 group endpoints** (`getGroupList`, `sendMessageFile`, `sendGroupFile`), **groupId `@g.us` preservation**, **`error` field populated on all failures**, **Resend email notifications** (welcome, API-key-rotated, disconnect, reconnect, quota 90%, payment failed), **public Developer Docs** at `/developer`, **modal portal fix**, **100% message privacy** (received/sent panels + Message Logs page removed from UI). |
| 10 | 21/21 | **Security Audit**: SEC-001 strict CORS allowlist (rejects wildcard-with-credentials), SEC-002 Stripe/Razorpay/PayPal webhook signature enforcement (503 if unsigned), SEC-003 `url_guard.py` SSRF defense (RFC1918/loopback/link-local/CGNAT/IPv6-ULA + non-http schemes + redirect-hop re-check), SEC-005 Node internal auth via `X-Internal-Secret` with `crypto.timingSafeEqual`. |
| 11 | 23/23 | **SSRF guard reorder (defence in depth)**: `url_guard.check_url()` now fires BEFORE session resolution in `/api/v1/messages`, `/api/v2/sendMessage`, `/api/v2/sendGroup`, `/api/v2/sendDocument`. Unsafe URLs (metadata/loopback/RFC1918) are refused even with no connected session. **Brand cleanup**: webhook payload now sends `X-Wa9x-Signature` + `X-Wa9x-Event` (dual-send with legacy `X-Wapihub-*` for backward compat). ApiDocs + DeveloperDocs updated. |
| 12 | 11/11 (+48/48 reg) | **Webhook Replay Tool**: failed deliveries now persist their payload in `db.webhook_failures` so customers can retry when their endpoint recovers. New endpoints: `GET /api/me/webhook/failures[?only_pending=true]`, `POST /api/me/webhook/failures/{id}/replay`, `POST /api/me/webhook/failures/replay-all` (capped at 100, throttled 0.3s), `DELETE /api/me/webhook/failures/{id}` (dismiss). New Settings UI section shows recent failures with per-row Replay/Dismiss + a "Replay all pending" action, badge shows pending count, replayed rows show green `ok: HTTP 200` / red `failed:` badge. Successful manual replay also resets `webhook_consecutive_failures`. Sends `X-Wa9x-Replay: true` header so customer code can dedupe. |
| 13 | 9/9 (+57/57 reg) | **Disconnect Reason & History**: Node.js `server.js` now labels every disconnect code (Baileys `DisconnectReason` → human-readable string, e.g. `440 → "Replaced by another device"`) and POSTs an event to a new internal endpoint `POST /api/internal/disconnect-event` (guarded by `X-Internal-Secret`). Backend persists the latest reason on `wa_sessions` (`last_disconnect_code/label/reason/at/terminal`) AND appends to a capped `db.disconnect_events` collection (auto-trimmed to newest 100 per session). `GET /api/sessions/{id}/status` and `GET /api/sessions/{id}/disconnect-history` return the info. **SessionDetail UI** shows a "Why did this drop?" yellow banner with the code, timestamp, and an actionable hint (e.g. "Unlink an unused device on your phone, then re-scan"), plus a collapsible "Disconnect history" timeline. Terminal disconnects auto-fire the "Service Disconnected" email with the reason. |
| 14 | bug_testing_agent verdict: FIXED (+43/43 reg) | **Fallback "Why did this drop?" for legacy sessions**: user reported that Shruti Agro's session was in `qr` state but no reason banner showed (because the disconnect happened before the tracking pipeline was deployed → `last_disconnect_label` was empty). Fix: banner now ALWAYS renders when session is not connected. If a label exists → shows it + hint + timestamp. Otherwise → shows "Reason not recorded for this drop" + a bulleted list of the 3 most common causes (someone else linked, logged out from phone, WhatsApp block) + a promise that future disconnects will be labelled. Also hardened `/api/internal/disconnect-event`: if caller omits `label` but provides a known `code`, backend derives the friendly label itself (defence in depth). |
| 15 | testing_agent verdict: 100% (5/5 pytest + 4/4 curl + 3/3 UI) | **DB-vs-Node desync fix (intermittent "session disconnected" 400)** — the daily false-positive that another Emergent agent (rice-mill customer) diagnosed and reported. Root cause: Baileys silently reconnects but the DB `status` flag lagged behind Node's in-memory socket state; API calls short-circuited on the stale DB read and returned 400. **Fixes**: (1) New `POST /api/internal/connect-event` (X-Internal-Secret guarded) — Node fires this on every `connection.open` (initial link + silent reconnect) → DB flips to `connected` instantly. (2) `_resolve_session` in `v2_compat.py` now runs `_live_check_and_maybe_reconnect()` against Node before rejecting — if Node says `connected`, DB is just stale and gets synced; if Node says `not_started` (process restart), backend eagerly calls `start_session` + polls up to 3s for reconnection. (3) Error messages now embed the LIVE Node status (not stale DB one). Also flipped default of API-key column on Sessions list to **unhidden** by default (user's own request — the other agent thought the key was hidden). |
| 16 | 8/8 (+70/70 reg) | **Live-check cache + API Reliability Dashboard** (both from user's list). (a) Live-check positive cache: `_resolve_session` caches "connected" results for 2s in-memory to avoid hammering Node during bulk-send workloads — negative states (disconnected/qr) bypass the cache. (b) New `metrics.py` module + `ApiMetricsMiddleware` records every `/api/v1/*` and `/api/v2/*` request into `db.api_metrics` with method/path/status/latency/session_id/user_id and a 7-day TTL index so the collection stays bounded. New admin endpoint `GET /api/admin/reliability?window=5m\|1h\|6h\|24h\|7d[&session_id=x][&bucket_minutes=1..60]` returns total/success_rate/4xx/5xx counts, p50/p95/p99 latency, top_failing_routes, by_status breakdown, per_session activity, and a time-series for charting. Plus `GET /api/admin/sessions` (flat list with customer email) for the filter dropdown. New page **`/app/reliability`** (admin-only, added to sidebar with `ChartLineUp` icon) shows the full dashboard: 4 KPI cards + 3 latency cards + stacked area chart (recharts, ok/4xx/5xx) + top failing routes panel + status code breakdown + per-session activity table. Auto-refresh every 15s (5m/1h) or 60s (longer windows). |
| 17 (2026-09-06) | 230/235 pytest (5 pre-existing env failures: webhook secrets unset, no git origin) + local QR/pair + GitHub-block simulation + UI smoke | **VPS pairing/QR failure RCA + migration**. Root causes: (1) OLD VPS could not reach WhatsApp at all (`408 WebSocket Error` ×20 → give up) — user migrated to a new VPS (Virtualizor clone, new IP, Cloudflare A record updated). (2) NEW VPS blocks `raw.githubusercontent.com` → Baileys `fetchLatestBaileysVersion()` failed → stale bundled WA-web version → `405 Connection Failure`. (3) Cloudflare replaces origin **502/504** with its own branded page, hiding the real Baileys error ("origin returned invalid/incomplete response"). **Fixes**: Baileys `7.0.0-rc9 → rc14` (WASM no-SIMD VPS fix, GHSA security fix, newer bundled version); `resolveWaVersion()` in `server.js` = GitHub (8s) → `fetchLatestWaWebVersion()` from web.whatsapp.com (8s) → in-memory cache → pinned `FALLBACK_WA_VERSION`; `dns.setDefaultResultOrder("ipv4first")`; `/pair` now waits (≤15s) for `sock.ws.isOpen && status==="qr"` before `requestPairingCode` and returns the disconnect label/code if the socket died; all wa-service proxy errors in `server.py` return **503 not 502**; new Node `GET /diag` + admin `GET /api/admin/wa-service/diag` (node/baileys versions, wa-web version+source, wasm_simd, reachability probes for github/whatsapp/whatsapp_sw, in-memory session list); ServiceCreate Step 5 shows a red **"WhatsApp connection failed"** banner with label/code/raw reason + **Retry connection** button (`POST /sessions/{id}/restart` then re-pair for phone method); polling also picks up `pairing_code` from status. Verified on the user's new VPS: diag shows baileys rc14, all probes ok, 2 sessions connected. |
| 24 (2026-12-03) | local: new session QR OK + pairing code OK on 7.0.1, diag shows wa-web 2.3000.1057352377 | **QR "Couldn't link device" fix — Baileys `7.0.0-rc14 → 7.0.1`** (stable released 2026-12-01, 7.0.1 on 12-03). Root cause per GitHub issues #2679/#2737: rc14 doesn't handle the new `companion_reg_refresh` notification during QR pairing → phone shows "Couldn't link device"; pairing code path was unaffected. 7.0.1 also bundles the new pinned version `1056491763`. Our wa-web-first version resolution matches the maintainers' current advice. |
| 23 (2026-12-02) | UI smoke via Playwright: Link with code → pairing code BB1Q-AZEZ in <5s, polling runs | **Re-link existing service by pairing code**. SessionDetail gets a **"Link with code"** button (next to Show QR, only when not connected) → `components/PairCodeModal.jsx`: phone prefilled from `session.phone`, `POST /sessions/{id}/pair`, shows 8-char code (XXXX-XXXX) + copy + steps, polls `/status` every 2.5s until `connected`, shows disconnect reason on failure. Same session id → same API key/webhook/settings (user requirement: API must not change on re-link). Also fixed a non-existent `btn-primary` class (→ `btn-brand`) on the ServiceCreate retry button. |
| 22 (2026-12-01) | node --check + eslint clean, service restarted locally | **500 'badSession' no longer wipes creds**. User's 'Shruti Agro' session got `LOGGED_OUT` with code 500 after the update. Baileys source (`getErrorCodeFromStreamError`) defaults *any* `<stream:error>` without a numeric code to 500 and `<failure>` without reason → 500, so 500 is a catch-all for transient server-side stream errors. Removed `badSession` from TERMINAL (now 401/403/411 only); label changed to "WhatsApp stream error (server-side, usually temporary)"; SessionDetail hint updated. Affected session must be re-linked once. |
| 21 (2026-12-01) | testing_agent iteration_13: backend 8/8, frontend 3/3 flows pass; ghost-session fix verified by curl | **Version Watchdog + Admin "WhatsApp engine" diag cards**. wa-service: `runVersionCheck()` runs 5 min after boot then hourly — fetches live version from web.whatsapp.com, updates the cache, and rolling-reconnects (5s apart) any *connected* session whose `m.waVersion` is older; 405-rejected versions are blacklisted for 6h (`markVersionRejected`/`isVersionRejected`) and skipped by `resolveWaVersion`. `GET /diag` now also returns `process.{pid,uptime_s,rss_mb,node_processes}` (pgrep `[n]ode server.js`), `version_watchdog` state, `rejected_versions`, `sessions_total/connected`, per-session `phone/wa_version/error_label/last_disconnect_at`. New `POST /diag/version-check` → backend `POST /api/admin/wa-service/version-check`. Frontend `components/WaEngineDiag.jsx` mounted on Admin → System: 4 KPI cards (WA version+source, Baileys/Node, Node processes — red if ≠1, Sessions), Reachability / Version watchdog / Process cards, sessions table with "stale" marker, "Check version now" + Refresh, 30s auto-refresh. Fix: `/logout` detaches `connection.update` before `sock.logout()` so deleted sessions no longer reappear as ghost `logged_out` rows. Open minor: concurrent version-check returns in-progress state (low impact). |
| 20 (2026-12-01) | local: SIGTERM → clean exit in <3s, respawn OK, new session QR OK; eslint clean | **Mass logout post-mortem + hardening**. On the VPS, `supervisorctl restart wa9x-wa-service` left the OLD node process alive (orphan, pid still bound to :3001 → new process `spawn error`/EADDRINUSE). For a window two processes shared the same creds → WhatsApp sent **440 Stream Errored (conflict)** → old code treated 440 as TERMINAL and `rmSync`'d the auth dir → the other process crashed on `saveCreds` ENOENT → 4 sessions logged out (need re-link). Fixes in `server.js`: 440 removed from TERMINAL (status `disconnected`, creds kept, reconnect after 30s+backoff); `creds.update` handler wrapped in try/catch + mkdir; graceful `SIGTERM`/`SIGINT` handler closes all sockets then exits; `EADDRINUSE` logs a clear "another wa-service is running" message and exits; `unhandledRejection` logged instead of crashing. `setup-vps.sh` supervisor entry: `stopsignal=TERM stopwaitsecs=15`. `auto-update.sh` always restarts `wa9x-wa-service`. **Real source of the duplicate process**: the backend's in-process watchdog `wa_supervisor.py` respawns Node whenever :3001 is free for 15s — on the VPS it fought supervisor's own `wa9x-wa-service` program. Now `wa_supervisor.start()` is a no-op when `WA_SERVICE_EXTERNAL=1` or `supervisorctl status wa9x-wa-service` shows the program exists (auto-detect); `setup-vps.sh` writes `WA_SERVICE_EXTERNAL=1`. **Rule (updated iter 22): only 401/403/411 may wipe creds — 500 is Baileys' catch-all for unknown stream errors, NOT a corrupt auth file; exactly one Node process per host.** |
| 19 (2026-12-01) | local: new session with GitHub pin → 405; with live version → QR ✅; eslint clean | **Mass 405 disconnect (all sessions, VPS + preview, same minute)**. WhatsApp deprecated the Baileys GitHub-pinned WA-web version `2.3000.1043857760`; live `web.whatsapp.com` advertises `1056653580`. `resolveWaVersion()` order flipped to **wa-web (live) → github → cache → pinned**, `FALLBACK_WA_VERSION` bumped to `1056653580`, and `startSession` passes `afterRejection: lastErrorCode === 405` which drops the in-memory cache so a rejected version is never retried. Lesson: never prefer the GitHub pin — real browsers' version is what WhatsApp accepts. |
| 18 (2026-09-06) | 76/76 pytest (iter4/5/9 + security) + 9 media tests + raw-contract curl (backend→Node) + **live on VPS: sendDocument(file) 201 + sendMessage(url) 201** | **Outbound media no longer touches disk**. Backend used to write every upload/URL-fetch to `/app/wa-service/uploads` and pass a `file_path` to Node (hardcoded pod path — also wrong on the VPS where the install dir is `/opt/wa9x`). Now `wa_client.send_media(session_id, to, data: bytes, caption, file_name, mime_type)` POSTs the raw bytes to Node `POST /sessions/:id/send-media` (`application/octet-stream`, metadata in `X-Wa-To`, `X-Wa-Mime`, `X-Wa-Caption-B64`, `X-Wa-File-Name-B64`; 180s timeout) and Node hands the **Buffer** straight to Baileys (`{image: buf}` / `{video: buf}` / `{audio: buf}` / `{document: buf}`). `express.raw` route-level, 120mb limit. `_send_media_one(..., data, ...)` signature changed; all 7 call sites (dashboard send-media, v1 media_url, scheduled dispatcher, v2 sendMessage url, sendDocument file/url, sendMessageFile, sendGroupFile) updated; `_read_upload_capped()` helper enforces `MAX_FILE_SIZE_BYTES` in memory. Node `send-group` with `url` also sends from Buffer (no tmp file). Inbound media still lands on local disk via Node (`wa-service/uploads/inbound`, persistent volume on VPS) — P2 backlog. Follow-ups from the live VPS debug: `url_guard.safe_get` now sends a browser-like UA/Accept (CDNs 403 the default python-httpx UA); `url_guard.describe_error()` keeps the exception class so `"Failed to fetch url: "` is never empty; `wa_client.send_media` translates old-Node `"to and file_path required"` into *"wa-service is running outdated code — restart wa9x-wa-service"*. ESLint 9 flat configs added (`/app/eslint.config.mjs` delegating to `frontend/eslint.config.js` + `wa-service/eslint.config.js`; 0 errors). |

### Iteration 5 — wa.9x.design Rebrand & Pairing Code (110/111 + 1 fix = 111/111)
- ✅ Mass rebrand: WapiHub→wa.9x.design, 360messenger refs purged, color blue→green, api key prefix wapi_→wa9x_
- ✅ Admin email seamlessly migrated; old admin@wapihub.com correctly returns 401
- ✅ **Baileys pairing code via phone**: new `POST /api/sessions/{id}/pair {phone}` proxies to `sock.requestPairingCode()`, returns 8-char code displayed in step 5 of wizard (verified live: real "4DTV6BW1" code generated)
- ✅ Session status endpoint now surfaces `pairing_code` and `pairing_phone` (post-fix)
- ✅ **5-step ServiceCreate wizard** at `/app/sessions/new`:
  1. Choose Method (Phone Number / Scan QR Code) + Service Name
  2. Phone input with 20 country codes
  3. Service Usage Guidelines (5 numbered points + warning + agreement checkbox)
  4. Preparing animation (4 sub-steps with green checkmarks)
  5. Pairing Code OR QR display with 15-min expiry + auto-check polling
- ✅ Plugin filenames renamed to `wa9x.php` / `wa9x-woocommerce.php`
- ✅ Webhook UA: `wa.9x.design-Webhook/1.0`

## v2 API endpoints (drop-in legacy compat)
| Method | Path | Auth | Body |
|---|---|---|---|
| POST | `/api/v2/sendMessage` | Bearer | multipart: phonenumber, text, url?, delay? |
| POST | `/api/v2/sendGroup` | Bearer | multipart: groupId, text, url?, delay? |
| GET | `/api/v2/message/status` | Bearer | ?id= |
| GET | `/api/v2/message/sentMessages` | Bearer | ?page=&phonenumber= |
| GET | `/api/v2/message/receivedMessages` | Bearer | ?page=&phonenumber= |
| GET | `/api/v2/account` | Bearer | — |

Delay format: `MM-DD-YYYY HH:MM` (GMT). Past/invalid delays return 400.

## Configuration (env vars)
```
WA_AUTH_DIR=/app/wa-service/auth
INTERNAL_SECRET=<long-random>
BACKEND_PUBLIC_URL=https://...
FRONTEND_URL=https://...
JWT_SECRET=<long-random>
ADMIN_EMAIL=admin@wa.9x.design / ADMIN_PASSWORD=admin123

STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET
RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET
PAYPAL_MODE=sandbox|live, PAYPAL_CLIENT_ID, PAYPAL_SECRET, PAYPAL_WEBHOOK_ID
```

## Backlog / Known Improvements
- **P1**: ~~SSRF / size-cap guards on `media_url` and `v2/sendMessage url=` server-side fetch~~ ✅ SEC-003 shipped; guard now runs before session resolve (iter 11)
- **P1**: Phone country-code heuristic (currently `len <= 11`) is fragile — replace with deterministic
- **P1**: Bulk CSV with 500+ rows → background job (Celery/RQ)
- **P1**: Rate limiting + brute-force lockout on `/auth/login`
- **P1**: PairIn validation: digits-only + plausible E.164 length
- **P2**: HTTP status 201 vs body statusCode mismatch on v2 schedule path
- **P2**: scheduled_messages stuck-in-`running` recovery (>5min TTL)
- **P2**: Pair endpoint error mapping (already-registered → 409)
- **P2**: Drop `?token=` query auth (leaks into nginx logs)
- **P2**: server.py 1810 lines + v2_compat.py 1088 lines — split into routers/ subpackage
- **P2**: ~~PayPal webhook signature verification~~ ✅ done (iter 10) & Razorpay webhook secret enforcement
- **P2**: Ingress-level Cloudflare CORS override (backend is correct, edge injects wildcard) — infra concern
- **P3**: Inbound media → S3 for multi-pod scale, group features, password reset, 2FA, whitelabel domains, sub-customers (reseller-of-resellers)

## Next Tasks (User)
1. **Production**: Point `WA_AUTH_DIR` to a persistent volume so QR/pair links survive redeploys.
2. **Real WhatsApp link** — admin@wa.9x.design → /app/sessions/new → choose method → live test send/receive.
3. **Add gateway keys** to `/app/backend/.env`, restart, register webhook URLs at each provider.
4. **Plugins** — install WHMCS / WooCommerce plugins on dev sites and verify event firing.
5. **Auto-Update on VPS** — after first push to GitHub, re-deploy with
   `bash setup-vps.sh --git <your-repo-url>`. Then any future “Save to GitHub” can be pulled
   one-click via Admin → System → **Update Now**. The log tails live at
   `/var/log/wa9x-update.log`.

## Auto-Update endpoints (admin only)
| Method | Path | Returns |
|---|---|---|
| GET | `/api/admin/system/status` | install_dir, git_available, commit, short_commit, branch, last_commit, behind_count, fetch_ok, fetch_error, incoming_commits, last_update_at |
| GET | `/api/admin/system/log?lines=N` | `{log, exists}` — tails `/var/log/wa9x-update.log` |
| POST | `/api/admin/system/update` | spawns detached `deploy/auto-update.sh`; 30 s cooldown between calls; 400 if not a git checkout |
| GET | `/api/admin/wa-service/diag` | Node/Baileys versions, WA-web version + source (github/wa-web/cache/fallback), wasm_simd, reachability probes, in-memory sessions — first thing to check when QR/pairing fails on a VPS |

## VPS ops notes (learned 2026-09-06)
- Production VPS: `/opt/wa9x`, supervisor programs `wa9x-backend` + `wa9x-wa-service`, logs `/var/log/wa9x-*.{out,err}.log`, `WA_AUTH_DIR=/var/lib/wa9x/auth`.
- **Never return 502/504 from FastAPI** — Cloudflare swaps them for its own error page and the JSON `detail` is lost. Use 503.
- If Node logs show `code=405 Connection Failure` → WA-web version stale (GitHub blocked). `code=408 WebSocket Error ()` repeatedly → VPS cannot reach WhatsApp at all (network/IP) — change host.
- **Admin → Update only restarted the backend on the user's VPS** (its `.env` has `AUTO_UPDATE_RESTART_CMD="supervisorctl restart wa9x-backend"` from an old install) → Node kept running stale code for months. `auto-update.sh` now force-restarts `wa9x-wa-service` whenever it exists in supervisor, regardless of the env override.
- After "Save to GitHub": `cd /opt/wa9x && git pull && (cd wa-service && yarn install) && (cd frontend && yarn build) && supervisorctl restart wa9x-backend wa9x-wa-service`. A stale Node process (no restart) shows up as `404 /diag`. **Backend and Node must be restarted together** — the send-media contract (raw body + `X-Wa-*` headers) changed in iter 18.
- Pre-existing pytest failures in the preview env (not bugs): 4× `TestBillingWebhooks` (webhook secrets unset → 503 by design) + `TestAdminSystemUpdate` (no git origin). Run tests with `export $(grep REACT_APP_BACKEND_URL /app/frontend/.env)`.
- The user's VPS provider blocks GitHub's IP range (185.199.x.x → raw.githubusercontent.com, GitHub Pages such as pdfobject.com). Never point tests or media URLs there; `picsum.photos` works from that VPS.
