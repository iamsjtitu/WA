import { useCallback, useEffect, useState } from "react";
import api, { formatErr } from "../lib/api";
import {
  ArrowsClockwise,
  CheckCircle,
  Cpu,
  Globe,
  Pulse,
  ShieldCheck,
  Warning,
  WhatsappLogo,
  XCircle,
} from "@phosphor-icons/react";
import { toast } from "sonner";

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : "—");
const fmtUptime = (s) => {
  if (s == null) return "—";
  if (s < 60) return `${s}s`;
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};

export function WaEngineDiag() {
  const [diag, setDiag] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get("/admin/wa-service/diag");
      setDiag(data);
      setError(null);
    } catch (e) {
      setError(formatErr(e?.response?.data?.detail) || "wa-service unreachable");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [load]);

  const runCheck = async () => {
    setChecking(true);
    try {
      const { data } = await api.post("/admin/wa-service/version-check");
      toast.success(data.last_action || "Version check done");
      await load();
    } catch (e) {
      toast.error(formatErr(e?.response?.data?.detail) || "Version check failed");
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="border border-neutral-200 sharp" data-testid="wa-engine-card">
      <div className="px-6 py-4 border-b border-neutral-200 flex items-center justify-between">
        <h2 className="font-display font-semibold text-lg flex items-center gap-2">
          <WhatsappLogo size={18} weight="duotone" />
          WhatsApp engine
          <span className="text-xs font-mono text-neutral-500">wa-service · port 3001</span>
        </h2>
        <div className="flex items-center gap-2">
          <button
            onClick={runCheck}
            disabled={checking || !diag}
            className="px-3 py-1.5 text-sm border border-neutral-900 bg-neutral-900 text-white hover:bg-neutral-800 sharp inline-flex items-center gap-2 disabled:opacity-50"
            data-testid="version-check-now-btn"
          >
            <ShieldCheck size={14} weight="fill" />
            {checking ? "Checking…" : "Check version now"}
          </button>
          <button
            onClick={load}
            disabled={loading}
            className="px-3 py-1.5 text-sm border border-neutral-300 hover:border-neutral-900 sharp inline-flex items-center gap-2 disabled:opacity-50"
            data-testid="refresh-diag-btn"
          >
            <ArrowsClockwise size={14} className={loading ? "animate-spin" : ""} />
            Refresh
          </button>
        </div>
      </div>

      {error ? (
        <div className="px-6 py-6" data-testid="wa-engine-error">
          <div className="flex items-start gap-3 text-sm text-red-800 bg-red-50 border border-red-200 px-4 py-3 sharp">
            <XCircle size={18} weight="fill" className="text-red-600 shrink-0 mt-0.5" />
            <div>
              <div className="font-medium">wa-service is not responding</div>
              <div className="font-mono text-xs mt-1">{error}</div>
              <div className="text-xs mt-2 text-red-700">
                On the server: <code>supervisorctl status wa9x-wa-service</code> · <code>tail -30 /var/log/wa9x-wa-service.err.log</code>
              </div>
            </div>
          </div>
        </div>
      ) : !diag ? (
        <div className="px-6 py-8 text-sm text-neutral-500 font-mono">Loading…</div>
      ) : (
        <div className="px-6 py-5 space-y-6">
          <KpiRow diag={diag} />
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <ReachabilityCard reach={diag.reachability} />
            <WatchdogCard wd={diag.version_watchdog} rejected={diag.rejected_versions} />
            <ProcessCard diag={diag} />
          </div>
          <SessionsTable sessions={diag.sessions} live={diag.version_watchdog?.live_version || diag.wa_web_version} />
        </div>
      )}
    </div>
  );
}

function Kpi({ label, value, sub, tone = "neutral", testid }) {
  const tones = {
    neutral: "border-neutral-200",
    good: "border-emerald-300 bg-emerald-50/40",
    bad: "border-red-300 bg-red-50/60",
    warn: "border-amber-300 bg-amber-50/60",
  };
  return (
    <div className={`border sharp px-4 py-3 ${tones[tone]}`} data-testid={testid}>
      <div className="font-mono text-[11px] uppercase tracking-widest text-neutral-500">{label}</div>
      <div className="mt-1 font-display text-xl tracking-tight text-neutral-900 break-all">{value}</div>
      {sub ? <div className="mt-0.5 text-xs text-neutral-600 font-mono">{sub}</div> : null}
    </div>
  );
}

function KpiRow({ diag }) {
  const procs = diag.process?.node_processes;
  const procTone = procs === 1 ? "good" : procs == null ? "neutral" : "bad";
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
      <Kpi
        label="WhatsApp-Web version"
        value={diag.wa_web_version}
        sub={`source: ${diag.wa_web_version_source}`}
        tone={diag.wa_web_version_source === "fallback" ? "warn" : "good"}
        testid="kpi-wa-version"
      />
      <Kpi label="Baileys · Node" value={diag.baileys} sub={`node ${diag.node} · wasm simd ${diag.wasm_simd ? "yes" : "no"}`} testid="kpi-baileys" />
      <Kpi
        label="Node processes"
        value={procs == null ? "?" : procs}
        sub={procs === 1 ? "exactly one — healthy" : procs > 1 ? "DUPLICATE! sessions will conflict (440)" : "none detected"}
        tone={procTone}
        testid="kpi-node-processes"
      />
      <Kpi
        label="Sessions"
        value={`${diag.sessions_connected} / ${diag.sessions_total}`}
        sub="connected / loaded in memory"
        tone={diag.sessions_total > 0 && diag.sessions_connected === 0 ? "warn" : "neutral"}
        testid="kpi-sessions"
      />
    </div>
  );
}

function Probe({ name, p }) {
  return (
    <div className="flex items-center justify-between text-sm py-1.5 border-b border-neutral-100 last:border-0" data-testid={`probe-${name}`}>
      <span className="font-mono text-xs text-neutral-700">{name}</span>
      <span className="inline-flex items-center gap-2 font-mono text-xs">
        {p?.ok ? (
          <>
            <CheckCircle size={14} weight="fill" className="text-[#1FA855]" />
            HTTP {p.status} · {p.ms} ms
          </>
        ) : (
          <>
            <XCircle size={14} weight="fill" className="text-red-600" />
            {p?.error || "failed"} · {p?.ms ?? "—"} ms
          </>
        )}
      </span>
    </div>
  );
}

function ReachabilityCard({ reach }) {
  return (
    <div className="border border-neutral-200 sharp p-4" data-testid="reachability-card">
      <div className="font-display font-semibold flex items-center gap-2 mb-2">
        <Globe size={16} weight="duotone" /> Outbound reachability
      </div>
      <Probe name="web.whatsapp.com" p={reach?.whatsapp} />
      <Probe name="web.whatsapp.com/sw.js (version)" p={reach?.whatsapp_sw} />
      <Probe name="raw.githubusercontent.com" p={reach?.github} />
      <p className="text-[11px] text-neutral-500 mt-3 leading-relaxed">
        WhatsApp must be reachable. GitHub is optional (only a secondary version source).
      </p>
    </div>
  );
}

function WatchdogCard({ wd, rejected }) {
  return (
    <div className="border border-neutral-200 sharp p-4" data-testid="watchdog-card">
      <div className="font-display font-semibold flex items-center gap-2 mb-2">
        <Pulse size={16} weight="duotone" /> Version watchdog
        <span className="text-[11px] font-mono text-neutral-500">hourly</span>
      </div>
      <dl className="text-xs space-y-1.5">
        <Row k="Live version" v={wd?.live_version || "not checked yet"} />
        <Row k="Last check" v={fmtTime(wd?.last_check_at)} />
        <Row k="Next check" v={fmtTime(wd?.next_check_at)} />
        <Row k="Upgraded sessions" v={wd?.upgraded_total ?? 0} />
        <Row k="Last action" v={wd?.last_action || "—"} wrap />
        {wd?.last_error ? <Row k="Last error" v={wd.last_error} wrap bad /> : null}
        {rejected?.length ? <Row k="Rejected (405)" v={rejected.join(", ")} wrap bad /> : null}
      </dl>
    </div>
  );
}

function ProcessCard({ diag }) {
  const p = diag.process || {};
  return (
    <div className="border border-neutral-200 sharp p-4" data-testid="process-card">
      <div className="font-display font-semibold flex items-center gap-2 mb-2">
        <Cpu size={16} weight="duotone" /> Process
      </div>
      <dl className="text-xs space-y-1.5">
        <Row k="PID" v={p.pid ?? "—"} />
        <Row k="Uptime" v={fmtUptime(p.uptime_s)} />
        <Row k="Memory (RSS)" v={p.rss_mb != null ? `${p.rss_mb} MB` : "—"} />
        <Row k="Auth dir" v={diag.auth_dir} wrap />
        <Row k="Fallback version" v={diag.fallback_wa_web_version} />
      </dl>
    </div>
  );
}

function Row({ k, v, wrap, bad }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-neutral-500 font-mono shrink-0">{k}</dt>
      <dd className={`font-mono text-right ${wrap ? "break-all" : "truncate"} ${bad ? "text-red-700" : "text-neutral-900"}`}>{String(v)}</dd>
    </div>
  );
}

function SessionsTable({ sessions, live }) {
  if (!sessions?.length) {
    return (
      <div className="text-sm text-neutral-500 font-mono border border-dashed border-neutral-300 sharp px-4 py-6 text-center" data-testid="sessions-empty">
        No sessions loaded in wa-service yet.
      </div>
    );
  }
  return (
    <div className="border border-neutral-200 sharp overflow-x-auto" data-testid="engine-sessions-table">
      <table className="w-full text-sm">
        <thead className="bg-neutral-50 text-[11px] font-mono uppercase tracking-widest text-neutral-500">
          <tr>
            <th className="text-left px-4 py-2">Session</th>
            <th className="text-left px-4 py-2">Phone</th>
            <th className="text-left px-4 py-2">Status</th>
            <th className="text-left px-4 py-2">WA version</th>
            <th className="text-left px-4 py-2">Last error</th>
            <th className="text-right px-4 py-2">Retries</th>
          </tr>
        </thead>
        <tbody>
          {sessions.map((s) => (
            <tr key={s.session_id} className="border-t border-neutral-100" data-testid={`engine-session-${s.session_id}`}>
              <td className="px-4 py-2 font-mono text-xs">{s.session_id.slice(0, 8)}…</td>
              <td className="px-4 py-2 font-mono text-xs">{s.phone ? `+${s.phone}` : "—"}</td>
              <td className="px-4 py-2"><StatusPill status={s.status} /></td>
              <td className="px-4 py-2 font-mono text-xs">
                {s.wa_version || "—"}
                {s.wa_version && live && s.wa_version !== live ? (
                  <span className="ml-2 text-amber-700" title="older than live version">stale</span>
                ) : null}
              </td>
              <td className="px-4 py-2 text-xs text-neutral-700 max-w-[280px] truncate" title={s.error || ""}>
                {s.error_label || s.error || "—"}
                {s.error_code ? <span className="font-mono text-neutral-500 ml-1">({s.error_code})</span> : null}
              </td>
              <td className="px-4 py-2 font-mono text-xs text-right">{s.retry_count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StatusPill({ status }) {
  const map = {
    connected: "bg-emerald-50 text-emerald-800 border-emerald-200",
    qr: "bg-amber-50 text-amber-800 border-amber-200",
    connecting: "bg-neutral-100 text-neutral-700 border-neutral-200",
    disconnected: "bg-red-50 text-red-800 border-red-200",
    logged_out: "bg-red-50 text-red-800 border-red-200",
  };
  const cls = map[status] || map.connecting;
  return (
    <span className={`inline-flex items-center gap-1 border px-2 py-0.5 font-mono text-[11px] uppercase sharp ${cls}`}>
      {status === "connected" ? <CheckCircle size={11} weight="fill" /> : status === "qr" ? <Warning size={11} weight="fill" /> : null}
      {status}
    </span>
  );
}
