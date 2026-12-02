import express from "express";
import cors from "cors";
import qrcode from "qrcode";
import pino from "pino";
import { Boom } from "@hapi/boom";
import path from "path";
import fs from "fs";
import crypto from "node:crypto";
import dns from "node:dns";
import { execSync } from "node:child_process";
import { fileURLToPath } from "url";
import * as baileysPkg from "@whiskeysockets/baileys";

// Many VPSes advertise IPv6 but have a broken v6 route; prefer v4 so fetches to
// GitHub / WhatsApp don't hang on unreachable AAAA records.
dns.setDefaultResultOrder("ipv4first");

const {
  makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
} = baileysPkg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AUTH_ROOT = process.env.WA_AUTH_DIR || path.join(__dirname, "auth");
const FASTAPI_URL = process.env.FASTAPI_URL || "http://127.0.0.1:8001";
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || "";
const INBOUND_MEDIA_DIR = path.join(__dirname, "uploads", "inbound");

if (!fs.existsSync(AUTH_ROOT)) fs.mkdirSync(AUTH_ROOT, { recursive: true });
if (!fs.existsSync(INBOUND_MEDIA_DIR)) fs.mkdirSync(INBOUND_MEDIA_DIR, { recursive: true });

function extForMime(mime) {
  const m = (mime || "").toLowerCase();
  if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
  if (m.includes("png")) return ".png";
  if (m.includes("gif")) return ".gif";
  if (m.includes("webp")) return ".webp";
  if (m.includes("mp4")) return ".mp4";
  if (m.includes("3gp")) return ".3gp";
  if (m.includes("ogg")) return ".ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return ".mp3";
  if (m.includes("wav")) return ".wav";
  if (m.includes("pdf")) return ".pdf";
  if (m.includes("msword")) return ".doc";
  if (m.includes("officedocument.wordprocessingml")) return ".docx";
  if (m.includes("officedocument.spreadsheetml")) return ".xlsx";
  if (m.includes("plain")) return ".txt";
  if (m.includes("csv")) return ".csv";
  return ".bin";
}

const logger = pino({ level: "warn" });

function readBaileysVersion() {
  try {
    const p = path.join(__dirname, "node_modules", "@whiskeysockets", "baileys", "package.json");
    return JSON.parse(fs.readFileSync(p, "utf8")).version;
  } catch {
    return "unknown";
  }
}
const BAILEYS_PKG_VERSION = readBaileysVersion();

// WhatsApp Web version fallback. WhatsApp periodically rejects old client
// versions with 405 "Connection Failure", so the LIVE version advertised by
// web.whatsapp.com is preferred (it is what real browsers run right now).
// Baileys' GitHub pin is the second source; this constant is only used when
// both are unreachable. Keep it roughly current.
const FALLBACK_WA_VERSION = [2, 3000, 1056653580];
let cachedWaVersion = null;
let waVersionSource = "none";
// Versions WhatsApp answered with 405 → never hand them out again for 6h.
const rejectedVersions = new Map(); // "2.3000.x" -> rejectedAt (ms)
const REJECT_TTL_MS = 6 * 60 * 60 * 1000;

function markVersionRejected(v) {
  const key = Array.isArray(v) ? v.join(".") : String(v);
  if (!rejectedVersions.has(key)) console.log(`[wa] WA-web version ${key} rejected by WhatsApp (405) — blacklisted for 6h`);
  rejectedVersions.set(key, Date.now());
}
function isVersionRejected(v) {
  const key = Array.isArray(v) ? v.join(".") : String(v);
  const at = rejectedVersions.get(key);
  if (!at) return false;
  if (Date.now() - at > REJECT_TTL_MS) {
    rejectedVersions.delete(key);
    return false;
  }
  return true;
}

async function resolveWaVersion({ afterRejection = false } = {}) {
  const withTimeout = (p, ms = 8000) =>
    Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);
  if (afterRejection) cachedWaVersion = null; // never reuse a version WA just rejected
  // 1. Live client_revision from web.whatsapp.com
  // 2. Baileys-pinned version on GitHub
  // 3. Last good in-memory value  4. Hard-coded pin
  // Any candidate that WhatsApp recently rejected (405) is skipped.
  const sources = [
    ["wa-web", () => fetchLatestWaWebVersion()],
    ["github", () => fetchLatestBaileysVersion()],
  ];
  for (const [name, fn] of sources) {
    try {
      const res = await withTimeout(fn());
      if (res?.isLatest && Array.isArray(res.version)) {
        if (isVersionRejected(res.version)) {
          console.error(`[wa] version source ${name} returned rejected version ${res.version.join(".")} — skipping`);
          continue;
        }
        cachedWaVersion = res.version;
        waVersionSource = name;
        return res.version;
      }
      if (res?.error) console.error(`[wa] version source ${name} failed: ${res.error.message}`);
      else if (!res) console.error(`[wa] version source ${name} timed out (8s)`);
    } catch (e) {
      console.error(`[wa] version source ${name} threw: ${e.message}`);
    }
  }
  if (cachedWaVersion && !isVersionRejected(cachedWaVersion)) {
    waVersionSource = "cache";
    return cachedWaVersion;
  }
  waVersionSource = "fallback";
  return FALLBACK_WA_VERSION;
}

// ---- Hourly version watchdog -------------------------------------------
// WhatsApp periodically stops accepting older WA-web versions (mass 405).
// Every hour we fetch the live version; if connected sessions run something
// older we do a rolling reconnect (registered sessions reconnect in ~2s, no
// QR) so they are never caught by a sudden rejection.
const VERSION_CHECK_MS = 60 * 60 * 1000;
const VERSION_CHECK_FIRST_MS = 5 * 60 * 1000;
const versionWatchdog = {
  enabled: true,
  interval_ms: VERSION_CHECK_MS,
  last_check_at: null,
  next_check_at: null,
  live_version: null,
  last_action: null,
  last_error: null,
  upgraded_total: 0,
  running: false,
};

async function runVersionCheck(trigger = "timer") {
  if (versionWatchdog.running) return versionWatchdog;
  versionWatchdog.running = true;
  versionWatchdog.last_check_at = new Date().toISOString();
  versionWatchdog.last_error = null;
  try {
    const res = await Promise.race([
      fetchLatestWaWebVersion(),
      new Promise((r) => setTimeout(() => r(null), 8000)),
    ]);
    if (!res?.isLatest || !Array.isArray(res.version)) {
      throw new Error(res?.error?.message || "web.whatsapp.com version fetch failed/timed out");
    }
    const live = res.version.join(".");
    versionWatchdog.live_version = live;
    if (isVersionRejected(res.version)) {
      versionWatchdog.last_action = `live ${live} is blacklisted (405) — no action`;
      return versionWatchdog;
    }
    cachedWaVersion = res.version;
    const stale = [...sessions.entries()].filter(
      ([, m]) => m.status === "connected" && m.waVersion && m.waVersion !== live
    );
    if (stale.length === 0) {
      versionWatchdog.last_action = `${trigger}: live ${live}, all connected sessions current`;
      return versionWatchdog;
    }
    console.log(`[wa] version watchdog (${trigger}): live ${live}, rolling-reconnect ${stale.length} session(s)`);
    let done = 0;
    for (const [id, m] of stale) {
      try {
        await startSession(id);
        done += 1;
        console.log(`[wa] version watchdog: session ${id} reconnected (was ${m.waVersion} → ${live})`);
      } catch (e) {
        console.error(`[wa] version watchdog: session ${id} reconnect failed: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
    versionWatchdog.upgraded_total += done;
    versionWatchdog.last_action = `${trigger}: upgraded ${done}/${stale.length} session(s) to ${live}`;
  } catch (e) {
    versionWatchdog.last_error = e.message;
    versionWatchdog.last_action = `${trigger}: check failed`;
    console.error(`[wa] version watchdog error: ${e.message}`);
  } finally {
    versionWatchdog.running = false;
    versionWatchdog.next_check_at = new Date(Date.now() + VERSION_CHECK_MS).toISOString();
  }
  return versionWatchdog;
}

// session_id -> { sock, status, qrDataUrl, phone, lastError, lastErrorCode, lastErrorReason, lastDisconnectAt, retryCount, keepAliveTimer, reconnectTimer }
const sessions = new Map();

// Human-friendly labels for Baileys disconnect codes so customers understand
// WHY their session dropped without having to Google the code.
const DISCONNECT_LABELS = {
  400: "Bad request (protocol mismatch)",
  401: "Logged out from phone (unlinked)",
  403: "Forbidden / banned by WhatsApp",
  405: "Method not allowed",
  408: "Timed out",
  411: "Multi-device not enabled",
  428: "Connection closed by WhatsApp",
  440: "Replaced by another device (someone else linked to this number)",
  500: "WhatsApp stream error (server-side, usually temporary)",
  503: "WhatsApp service unavailable",
  515: "Restart required (auto-reconnecting)",
};

function labelForCode(code) {
  if (!code) return "Unknown";
  return DISCONNECT_LABELS[code] || `Disconnect code ${code}`;
}

// Notify FastAPI when a disconnect happens so it can persist the reason for
// the customer to see. Fire-and-forget — never block the WA loop.
async function notifyDisconnect(sessionId, code, reason, terminal) {
  try {
    const fastapi = process.env.FASTAPI_URL || "http://127.0.0.1:8001";
    const secret = process.env.INTERNAL_SECRET || "";
    const body = JSON.stringify({
      session_id: sessionId,
      code: code || null,
      reason: reason || null,
      label: labelForCode(code),
      terminal: !!terminal,
      at: new Date().toISOString(),
    });
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 3000);
    await fetch(`${fastapi}/api/internal/disconnect-event`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": secret,
      },
      body,
      signal: ctrl.signal,
    }).finally(() => clearTimeout(t));
  } catch (e) {
    console.error(`[wa] notifyDisconnect failed session=${sessionId}: ${e.message}`);
  }
}

// Notify FastAPI when connection becomes OPEN so DB status flips to
// "connected" immediately (fixes DB-vs-Node desync during silent reconnects).
async function notifyConnect(sessionId, phone) {
  try {
    const fastapi = process.env.FASTAPI_URL || "http://127.0.0.1:8001";
    const secret = process.env.INTERNAL_SECRET || "";
    const body = JSON.stringify({
      session_id: sessionId,
      phone: phone || null,
      at: new Date().toISOString(),
    });
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 3000);
    await fetch(`${fastapi}/api/internal/connect-event`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": secret,
      },
      body,
      signal: ctrl.signal,
    }).finally(() => clearTimeout(t));
  } catch (e) {
    console.error(`[wa] notifyConnect failed session=${sessionId}: ${e.message}`);
  }
}

// Retry limits — after ~5 minutes of failed reconnects we stop and mark
// disconnected. Users can then click "Reconnect" from the UI which resets
// the counter.
const MAX_RECONNECT_ATTEMPTS = 20;
const KEEPALIVE_INTERVAL_MS = 4 * 60 * 1000; // 4 minutes

function computeBackoff(attempt) {
  // Exponential backoff with ±20% jitter, capped at 60s
  const base = Math.min(60_000, 3_000 * Math.pow(2, Math.max(0, attempt - 1)));
  const jitter = base * (0.8 + Math.random() * 0.4);
  return Math.round(jitter);
}

function clearTimers(meta) {
  if (meta.keepAliveTimer) {
    clearInterval(meta.keepAliveTimer);
    meta.keepAliveTimer = null;
  }
  if (meta.reconnectTimer) {
    clearTimeout(meta.reconnectTimer);
    meta.reconnectTimer = null;
  }
}

function scheduleReconnect(sessionId, delayMs, reason) {
  const meta = sessions.get(sessionId) || {};
  if (meta.reconnectTimer) clearTimeout(meta.reconnectTimer);
  meta.retryCount = (meta.retryCount || 0) + 1;
  if (meta.retryCount > MAX_RECONNECT_ATTEMPTS) {
    console.error(
      `[wa] session ${sessionId} giving up after ${MAX_RECONNECT_ATTEMPTS} attempts (last: ${reason})`
    );
    meta.status = "disconnected";
    meta.lastError = `Auto-reconnect gave up after ${MAX_RECONNECT_ATTEMPTS} attempts. Reason: ${reason}`;
    sessions.set(sessionId, meta);
    return;
  }
  console.log(
    `[wa] session ${sessionId} reconnect in ${delayMs}ms (attempt ${meta.retryCount}, reason=${reason})`
  );
  meta.reconnectTimer = setTimeout(() => {
    startSession(sessionId).catch((e) =>
      console.error(`[wa] reconnect failed session=${sessionId}: ${e.message}`)
    );
  }, delayMs);
  sessions.set(sessionId, meta);
}

async function startSession(sessionId) {
  const sessionDir = path.join(AUTH_ROOT, sessionId);
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  // If a previous socket exists, close & clear it before starting a new one
  const existing = sessions.get(sessionId);
  if (existing?.sock) {
    try {
      // end() aborts any WS reconnect logic inside Baileys and releases handles
      existing.sock.end?.(undefined);
      existing.sock.ev.removeAllListeners?.();
    } catch (e) {
      /* ignore */ void e;
    }
    clearTimers(existing);
    // Give the WS a moment to actually close before spawning the replacement
    // so we don't briefly have two live sockets fighting over the same creds.
    await new Promise((r) => setTimeout(r, 100));
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const version = await resolveWaVersion({ afterRejection: existing?.lastErrorCode === 405 });
  console.log(
    `[wa] session ${sessionId} starting — wa-web v${version.join(".")} (${waVersionSource}), baileys ${BAILEYS_PKG_VERSION}, node ${process.version}`
  );

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.macOS("Chrome"),
    printQRInTerminal: false,
    syncFullHistory: false,
    // Baileys internal WS keep-alive; complements our own presence pings
    keepAliveIntervalMs: 30_000,
    // Reject connection if server takes too long; forces a fresh retry
    connectTimeoutMs: 60_000,
    // Retry the initial handshake on transient network errors
    retryRequestDelayMs: 500,
  });

  const meta = sessions.get(sessionId) || {};
  meta.sock = sock;
  meta.status = meta.status || "connecting";
  meta.qrDataUrl = null;
  meta.lastError = null;
  meta.retryCount = meta.retryCount || 0;
  meta.waVersion = version.join(".");
  sessions.set(sessionId, meta);

  sock.ev.on("creds.update", async () => {
    try {
      if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });
      await saveCreds();
    } catch (e) {
      // Never let a disk hiccup (or a wiped dir) take the whole process down.
      console.error(`[wa] session ${sessionId} saveCreds failed: ${e.message}`);
    }
  });

  // Inbound message listener — forward to FastAPI
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const m of messages) {
      try {
        if (!m.key || m.key.fromMe) continue;
        const remote = m.key.remoteJid || "";
        if (
          remote.endsWith("@broadcast") ||
          remote.endsWith("@g.us") ||
          remote === "status@broadcast"
        )
          continue;
        const c = m.message;
        if (!c) continue;
        let text = "";
        let msgType = "text";
        let hasMedia = false;
        let mimeType = null;
        let fileName = null;
        if (c.conversation) text = c.conversation;
        else if (c.extendedTextMessage?.text) text = c.extendedTextMessage.text;
        else if (c.imageMessage) {
          text = c.imageMessage.caption || "";
          msgType = "image";
          hasMedia = true;
          mimeType = c.imageMessage.mimetype || "image/jpeg";
        } else if (c.videoMessage) {
          text = c.videoMessage.caption || "";
          msgType = "video";
          hasMedia = true;
          mimeType = c.videoMessage.mimetype || "video/mp4";
        } else if (c.documentMessage) {
          text = c.documentMessage.caption || c.documentMessage.fileName || "";
          msgType = "document";
          hasMedia = true;
          mimeType = c.documentMessage.mimetype || "application/octet-stream";
          fileName = c.documentMessage.fileName || null;
        } else if (c.audioMessage) {
          msgType = "audio";
          hasMedia = true;
          mimeType = c.audioMessage.mimetype || "audio/ogg";
        } else continue;

        // Download media to local file
        let mediaPath = null;
        if (hasMedia) {
          try {
            const buffer = await downloadMediaMessage(
              m,
              "buffer",
              {},
              { logger, reuploadRequest: sock.updateMediaMessage }
            );
            const ext = fileName
              ? path.extname(fileName) || extForMime(mimeType)
              : extForMime(mimeType);
            const finalName = `${m.key.id}${ext}`;
            mediaPath = path.join(INBOUND_MEDIA_DIR, finalName);
            fs.writeFileSync(mediaPath, buffer);
            if (!fileName) fileName = finalName;
          } catch (e) {
            console.error("[wa] media download failed:", e.message);
          }
        }

        const fromPhone = remote.split("@")[0];
        const payload = {
          session_id: sessionId,
          from: fromPhone,
          text,
          type: msgType,
          message_id: m.key.id,
          timestamp: Number(m.messageTimestamp || 0) * 1000,
          has_media: hasMedia,
          media_path: mediaPath,
          mime_type: mimeType,
          file_name: fileName,
        };
        fetch(`${FASTAPI_URL}/api/internal/inbound`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": INTERNAL_SECRET,
          },
          body: JSON.stringify(payload),
        }).catch((e) => console.error("[wa] inbound forward failed:", e.message));
      } catch (e) {
        console.error("[wa] inbound parse error:", e.message);
      }
    }
  });

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    const m = sessions.get(sessionId) || {};

    if (qr) {
      try {
        m.qrDataUrl = await qrcode.toDataURL(qr);
      } catch (e) {
        m.qrDataUrl = null;
      }
      m.status = "qr";
      m.lastError = null;
      m.lastErrorCode = null;
      m.lastErrorLabel = null;
      sessions.set(sessionId, m);
      console.log(`[wa] session ${sessionId} QR received`);
    }

    if (connection === "open") {
      m.status = "connected";
      m.qrDataUrl = null;
      m.phone = sock.user?.id?.split(":")[0]?.split("@")[0] || null;
      m.lastError = null;
      m.retryCount = 0; // reset on successful connect
      sessions.set(sessionId, m);
      // Push status to backend IMMEDIATELY so DB status is fresh even when
      // this was a silent reconnect (fixes intermittent "not connected" 400s).
      notifyConnect(sessionId, m.phone);
      // Keep-alive: send a presence update every 4 min so WhatsApp doesn't
      // silently drop the session as "idle". This is the #1 cause of daily
      // "1-3 day disconnects".
      if (m.keepAliveTimer) clearInterval(m.keepAliveTimer);
      m.keepAliveTimer = setInterval(() => {
        const s = sessions.get(sessionId);
        if (!s?.sock || s.status !== "connected") return;
        s.sock.sendPresenceUpdate?.("available").catch((e) =>
          console.error(`[wa] presence keep-alive failed ${sessionId}: ${e.message}`)
        );
      }, KEEPALIVE_INTERVAL_MS);
      sessions.set(sessionId, m);
      console.log(`[wa] session ${sessionId} connected as ${m.phone}`);
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || `code=${code}`;
      const detail = lastDisconnect?.error?.data?.message || lastDisconnect?.error?.output?.payload?.message;
      console.log(
        `[wa] session ${sessionId} connection closed code=${code} reason="${reason}"${detail ? ` detail="${detail}"` : ""}`
      );
      if (code === 405 && m.waVersion) markVersionRejected(m.waVersion);

      // Stop keep-alive on any close — will restart on reconnect
      if (m.keepAliveTimer) {
        clearInterval(m.keepAliveTimer);
        m.keepAliveTimer = null;
      }

      // Categorise the disconnect
      const CODES = DisconnectReason;
      // NOTE: 440 (connectionReplaced) is deliberately NOT terminal. It means
      // another socket with the same creds is online — almost always a second
      // wa-service process during a restart, or a transient WA-side conflict.
      // Wiping creds here caused mass logouts; keep them and retry slowly.
      // NOTE: 500 ("badSession") is Baileys' CATCH-ALL — any <stream:error>
      // without a numeric code (xml-not-well-formed, system-shutdown, unknown…)
      // or a <failure> without a reason lands here. It is almost never a
      // corrupted auth file, so it must not wipe creds either.
      const TERMINAL = new Set([
        CODES.loggedOut,        // 401 — user logged out from phone
        CODES.forbidden,        // 403 — banned / blocked
        CODES.multideviceMismatch, // 411 — MD not enabled
      ]);
      const IMMEDIATE_RECONNECT = new Set([
        CODES.restartRequired,  // 515 — the ~daily forced restart
      ]);

      if (TERMINAL.has(code)) {
        m.status = "logged_out";
        m.lastError = `Session terminated (${reason}). Please re-scan QR.`;
        m.lastErrorCode = code || null;
        m.lastErrorReason = reason;
        m.lastErrorLabel = labelForCode(code);
        m.lastDisconnectAt = new Date().toISOString();
        m.sock = null;
        m.qrDataUrl = null;
        m.retryCount = 0;
        sessions.set(sessionId, m);
        // Wipe credentials so a fresh QR is issued on next start
        try {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        } catch (e) {
          void e;
        }
        console.log(
          `[wa] session ${sessionId} TERMINAL close code=${code} reason=${reason} label="${labelForCode(code)}"`
        );
        notifyDisconnect(sessionId, code, reason, true);
        return;
      }

      m.status = "disconnected";
      m.lastError = reason;
      m.lastErrorCode = code || null;
      m.lastErrorReason = reason;
      m.lastErrorLabel = labelForCode(code);
      m.lastDisconnectAt = new Date().toISOString();
      sessions.set(sessionId, m);
      console.log(
        `[wa] session ${sessionId} transient close code=${code} reason=${reason} label="${labelForCode(code)}"`
      );
      notifyDisconnect(sessionId, code, reason, false);

      if (IMMEDIATE_RECONNECT.has(code)) {
        // WhatsApp asked us to reconnect immediately (restart required).
        // Skip the backoff so users don't see even a second of downtime.
        m.retryCount = 0;
        sessions.set(sessionId, m);
        scheduleReconnect(sessionId, 500, `restartRequired(${code})`);
      } else if (code === CODES.connectionReplaced) {
        // Give the competing socket time to die (e.g. old process shutting down)
        // before we try to take the connection back.
        const nextAttempt = (m.retryCount || 0) + 1;
        scheduleReconnect(sessionId, 30000 + computeBackoff(nextAttempt), `conflict(${code})`);
      } else {
        // Transient network / unknown — exponential backoff with jitter
        const nextAttempt = (m.retryCount || 0) + 1;
        scheduleReconnect(sessionId, computeBackoff(nextAttempt), `code=${code}`);
      }
    }
  });

  return sock;
}

function ensureSession(sessionId) {
  const m = sessions.get(sessionId);
  if (m && m.sock) return m;
  return null;
}

function jidFromPhone(phone) {
  const digits = String(phone).replace(/[^0-9]/g, "");
  return `${digits}@s.whatsapp.net`;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));

// SEC-005: gate every /sessions endpoint behind INTERNAL_SECRET so that if the
// Node port ever leaks past the firewall, attackers cannot drive WhatsApp
// sessions. /health stays public for liveness probes.
app.use((req, res, next) => {
  if (req.path === "/health") return next();
  if (!INTERNAL_SECRET) {
    // Refuse to serve if the operator forgot to set the secret.
    return res
      .status(503)
      .json({ error: "wa-service INTERNAL_SECRET is not configured" });
  }
  const provided = req.headers["x-internal-secret"] || "";
  if (
    provided.length !== INTERNAL_SECRET.length ||
    !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(INTERNAL_SECRET))
  ) {
    return res.status(401).json({ error: "unauthorized" });
  }
  return next();
});

app.get("/health", (_req, res) => res.json({ ok: true }));

// Diagnostics for VPS troubleshooting: versions + outbound reachability.
async function probe(url, ms = 8000) {
  const started = Date.now();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { method: "GET", signal: ctrl.signal, redirect: "manual" });
    return { ok: true, status: r.status, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, error: e.cause?.code || e.name || e.message, ms: Date.now() - started };
  } finally {
    clearTimeout(t);
  }
}

app.get("/diag", async (_req, res) => {
  const [github, whatsapp, waSw] = await Promise.all([
    probe("https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts"),
    probe("https://web.whatsapp.com/"),
    probe("https://web.whatsapp.com/sw.js"),
  ]);
  const version = await resolveWaVersion();
  const list = [];
  let connected = 0;
  for (const [id, m] of sessions.entries()) {
    if (m.status === "connected") connected += 1;
    list.push({
      session_id: id,
      status: m.status,
      phone: m.phone || null,
      wa_version: m.waVersion || null,
      error: m.lastError || null,
      error_code: m.lastErrorCode || null,
      error_label: m.lastErrorLabel || null,
      last_disconnect_at: m.lastDisconnectAt || null,
      retry_count: m.retryCount || 0,
    });
  }
  res.json({
    node: process.version,
    baileys: BAILEYS_PKG_VERSION,
    wa_web_version: version.join("."),
    wa_web_version_source: waVersionSource,
    fallback_wa_web_version: FALLBACK_WA_VERSION.join("."),
    rejected_versions: [...rejectedVersions.keys()].filter((k) => isVersionRejected(k)),
    wasm_simd: WebAssembly.validate(
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])
    ),
    reachability: { github, whatsapp, whatsapp_sw: waSw },
    process: {
      pid: process.pid,
      uptime_s: Math.round(process.uptime()),
      rss_mb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      node_processes: countNodeProcesses(),
    },
    version_watchdog: versionWatchdog,
    auth_dir: AUTH_ROOT,
    sessions_total: list.length,
    sessions_connected: connected,
    sessions: list,
  });
});

// How many `node server.js` processes exist on this host. Must be exactly 1 —
// a second instance shares the WhatsApp creds and triggers 440 conflicts.
function countNodeProcesses() {
  try {
    // [n]ode trick: the grep/pgrep shell itself doesn't match the pattern.
    const out = execSync(`pgrep -fc "[n]ode server.js"`, { encoding: "utf8", timeout: 3000 });
    return parseInt(out.trim(), 10) || 0;
  } catch (e) {
    // pgrep exits 1 when nothing matches
    return e?.status === 1 ? 0 : null;
  }
}

app.post("/diag/version-check", async (_req, res) => {
  const state = await runVersionCheck("manual");
  res.json(state);
});

app.post("/sessions/:id/start", async (req, res) => {
  const id = req.params.id;
  try {
    const existing = sessions.get(id);
    if (existing && existing.sock && ["connected", "qr", "connecting"].includes(existing.status)) {
      return res.json({ session_id: id, status: existing.status });
    }
    // Manual start resets the retry counter so we get a fresh reconnect budget
    if (existing) {
      existing.retryCount = 0;
      sessions.set(id, existing);
    }
    await startSession(id);
    const m = sessions.get(id);
    res.json({ session_id: id, status: m?.status || "connecting" });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/sessions/:id/pair", async (req, res) => {
  const id = req.params.id;
  const { phone } = req.body || {};
  if (!phone) return res.status(400).json({ error: "phone required" });

  // ensure session is started
  let m = sessions.get(id);
  if (!m || !m.sock) {
    try {
      await startSession(id);
      m = sessions.get(id);
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }
  // wait briefly for socket
  for (let i = 0; i < 30 && (!m?.sock); i++) {
    await new Promise((r) => setTimeout(r, 100));
    m = sessions.get(id);
  }
  if (!m?.sock) return res.status(500).json({ error: "socket init failed" });
  if (m.sock.authState?.creds?.registered) {
    return res.status(400).json({ error: "already registered" });
  }
  // requestPairingCode sends an IQ over the WS — it throws "Connection Closed"
  // if the handshake with WhatsApp hasn't finished yet. Wait until the socket
  // is actually open (QR event = handshake done) or the session died.
  for (let i = 0; i < 150; i++) {
    m = sessions.get(id);
    if (!m?.sock) break;
    if (m.sock.ws?.isOpen && m.status === "qr") break;
    if (["disconnected", "logged_out"].includes(m.status)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!m?.sock || ["disconnected", "logged_out"].includes(m.status)) {
    const why = m?.lastErrorLabel || m?.lastError || "connection closed";
    const code = m?.lastErrorCode ? ` (code ${m.lastErrorCode})` : "";
    return res.status(500).json({
      error: `WhatsApp connection failed before pairing: ${why}${code}`,
      error_code: m?.lastErrorCode || null,
    });
  }
  if (!m.sock.ws?.isOpen) {
    return res.status(500).json({
      error: "WhatsApp socket did not open within 15s — check server network / firewall to web.whatsapp.com",
    });
  }
  const cleanPhone = String(phone).replace(/[^0-9]/g, "");
  try {
    const code = await m.sock.requestPairingCode(cleanPhone);
    m.pairingCode = code;
    m.pairingPhone = cleanPhone;
    sessions.set(id, m);
    res.json({ pairing_code: code, phone: cleanPhone });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/sessions/:id/status", (req, res) => {
  const id = req.params.id;
  const m = sessions.get(id);
  if (!m) {
    return res.json({ session_id: id, status: "not_started", qr: null, phone: null });
  }
  res.json({
    session_id: id,
    status: m.status,
    qr: m.qrDataUrl,
    phone: m.phone || null,
    error: m.lastError || null,
    error_code: m.lastErrorCode || null,
    error_label: m.lastErrorLabel || null,
    last_disconnect_at: m.lastDisconnectAt || null,
    pairing_code: m.pairingCode || null,
    pairing_phone: m.pairingPhone || null,
  });
});

app.post("/sessions/:id/logout", async (req, res) => {
  const id = req.params.id;
  const m = sessions.get(id);
  try {
    if (m?.sock) {
      // Detach the close handler first — otherwise the 401 emitted by logout()
      // re-inserts a ghost "logged_out" entry after we delete it below.
      try {
        m.sock.ev.removeAllListeners("connection.update");
      } catch {}
      if (m.keepAliveTimer) clearInterval(m.keepAliveTimer);
      if (m.reconnectTimer) clearTimeout(m.reconnectTimer);
      try {
        await m.sock.logout();
      } catch {}
      try {
        m.sock.end();
      } catch {}
    }
    sessions.delete(id);
    const sessionDir = path.join(AUTH_ROOT, id);
    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch {}
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/sessions/:id/send", async (req, res) => {
  const id = req.params.id;
  const { to, text } = req.body || {};
  if (!to || !text) return res.status(400).json({ error: "to and text required" });

  const m = ensureSession(id);
  if (!m || m.status !== "connected") {
    return res.status(400).json({ error: `session not connected (status=${m?.status || "not_started"})` });
  }
  try {
    const jid = jidFromPhone(to);
    const result = await m.sock.sendMessage(jid, { text: String(text) });
    res.json({
      ok: true,
      message_id: result?.key?.id || null,
      to,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Outbound media arrives as a raw body from FastAPI (metadata in headers) and is
// handed to Baileys as a Buffer — nothing touches the disk on either side.
const RAW_MEDIA_LIMIT = "120mb";
function b64Header(req, name) {
  const v = req.headers[name];
  if (!v) return "";
  try {
    return Buffer.from(String(v), "base64").toString("utf8");
  } catch {
    return "";
  }
}

app.post(
  "/sessions/:id/send-media",
  express.raw({ type: () => true, limit: RAW_MEDIA_LIMIT }),
  async (req, res) => {
    const id = req.params.id;
    const to = req.headers["x-wa-to"];
    const buffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!to || !buffer || buffer.length === 0)
      return res.status(400).json({ error: "X-Wa-To header and non-empty body required" });
    const caption = b64Header(req, "x-wa-caption-b64");
    const fileName = b64Header(req, "x-wa-file-name-b64") || "file";
    const mt = String(req.headers["x-wa-mime"] || "").toLowerCase();

    const m = ensureSession(id);
    if (!m || m.status !== "connected") {
      return res
        .status(400)
        .json({ error: `session not connected (status=${m?.status || "not_started"})` });
    }
    try {
      const toStr = String(to);
      const jid = toStr.includes("@") ? toStr : jidFromPhone(toStr);
      let payload;
      if (mt.startsWith("image/")) {
        payload = { image: buffer, caption: caption || undefined };
      } else if (mt.startsWith("video/")) {
        payload = { video: buffer, caption: caption || undefined };
      } else if (mt.startsWith("audio/")) {
        payload = { audio: buffer, mimetype: mt, ptt: false };
      } else {
        payload = {
          document: buffer,
          mimetype: mt || "application/octet-stream",
          fileName,
          caption: caption || undefined,
        };
      }
      const result = await m.sock.sendMessage(jid, payload);
      res.json({
        ok: true,
        message_id: result?.key?.id || null,
        to,
      });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  }
);

app.get("/sessions/:id/groups", async (req, res) => {
  const id = req.params.id;
  const m = ensureSession(id);
  if (!m || m.status !== "connected") {
    return res.status(400).json({
      error: `session not connected (status=${m?.status || "not_started"})`,
    });
  }
  try {
    const all = await m.sock.groupFetchAllParticipating();
    const list = Object.values(all).map((g) => ({
      id: g.id?.replace(/@g\.us$/, ""),
      jid: g.id,
      subject: g.subject || "",
      desc: g.desc || "",
      owner: (g.owner || "").replace(/@s\.whatsapp\.net$/, ""),
      creation: g.creation || null,
      size: Array.isArray(g.participants) ? g.participants.length : 0,
      announce: !!g.announce,
      restrict: !!g.restrict,
      is_admin: Array.isArray(g.participants)
        ? g.participants.some(
            (p) => p.id === m.sock.user?.id && ["admin", "superadmin"].includes(p.admin)
          )
        : false,
    }));
    list.sort((a, b) => a.subject.localeCompare(b.subject));
    res.json({ ok: true, count: list.length, groups: list });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/sessions/:id/send-group", async (req, res) => {
  const id = req.params.id;
  const { group_id, text, url } = req.body || {};
  if (!group_id) return res.status(400).json({ error: "group_id required" });

  const m = ensureSession(id);
  if (!m || m.status !== "connected") {
    return res.status(400).json({ error: `session not connected (status=${m?.status || "not_started"})` });
  }

  const cleanGid = String(group_id).replace(/[^0-9A-Za-z\-]/g, "");
  const jid = `${cleanGid}@g.us`;
  try {
    let result;
    if (url) {
      // download into memory + send (image by default)
      const r = await fetch(url);
      if (!r.ok) return res.status(400).json({ error: `failed to fetch url: HTTP ${r.status}` });
      const buf = Buffer.from(await r.arrayBuffer());
      const ct = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      let payload;
      if (ct.startsWith("image/")) payload = { image: buf, caption: text || undefined };
      else if (ct.startsWith("video/")) payload = { video: buf, caption: text || undefined };
      else payload = { document: buf, mimetype: ct || "application/octet-stream", caption: text || undefined };
      result = await m.sock.sendMessage(jid, payload);
    } else {
      if (!text) return res.status(400).json({ error: "text or url required" });
      result = await m.sock.sendMessage(jid, { text: String(text) });
    }
    res.json({ ok: true, message_id: result?.key?.id || null, group_id: cleanGid });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Restart any persisted sessions on boot
async function restoreSessions() {
  if (!fs.existsSync(AUTH_ROOT)) return;
  const dirs = fs.readdirSync(AUTH_ROOT, { withFileTypes: true });
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const credsFile = path.join(AUTH_ROOT, d.name, "creds.json");
    if (fs.existsSync(credsFile)) {
      console.log(`[wa] restoring session ${d.name}`);
      startSession(d.name).catch((e) =>
        console.error(`restore ${d.name} failed:`, e.message)
      );
    }
  }
}

const PORT = process.env.PORT || 3001;
const server = app.listen(PORT, "127.0.0.1", () => {
  console.log(
    `[wa] service listening on :${PORT} — node ${process.version}, baileys ${BAILEYS_PKG_VERSION}, auth_dir=${AUTH_ROOT}`
  );
  restoreSessions();
  versionWatchdog.next_check_at = new Date(Date.now() + VERSION_CHECK_FIRST_MS).toISOString();
  setTimeout(() => {
    runVersionCheck("timer");
    setInterval(() => runVersionCheck("timer"), VERSION_CHECK_MS).unref();
  }, VERSION_CHECK_FIRST_MS).unref();
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(
      `[wa] FATAL: port ${PORT} already in use — another wa-service process is still running. ` +
        `Two instances share the same WhatsApp creds and WhatsApp will kick both (code 440). ` +
        `Kill the old one: pkill -f "node server.js"`
    );
  } else {
    console.error(`[wa] FATAL: server error ${e.message}`);
  }
  process.exit(1);
});

// Graceful stop: close every WhatsApp socket so the next process can take the
// connection over without a 440 conflict, then exit. Supervisor sends SIGTERM.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[wa] ${signal} received — closing ${sessions.size} session socket(s)`);
  for (const [id, m] of sessions.entries()) {
    try {
      if (m.reconnectTimer) clearTimeout(m.reconnectTimer);
      if (m.keepAliveTimer) clearInterval(m.keepAliveTimer);
      m.sock?.ev?.removeAllListeners?.("connection.update");
      m.sock?.end?.(undefined);
    } catch (e) {
      console.error(`[wa] session ${id} close failed: ${e.message}`);
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (e) => {
  console.error(`[wa] unhandledRejection: ${e?.stack || e}`);
});
