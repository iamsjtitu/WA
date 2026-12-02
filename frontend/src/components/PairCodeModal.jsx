import { useEffect, useRef, useState } from "react";
import { Copy, Spinner, CheckCircle, Warning } from "@phosphor-icons/react";
import { toast } from "sonner";
import api, { formatErr } from "../lib/api";
import { Modal } from "../pages/Sessions";

// Re-link an EXISTING service by pairing code. Same session id → same API key,
// webhook and settings; nothing is recreated.
export function PairCodeModal({ sessionId, defaultPhone, onClose, onConnected }) {
  const [phone, setPhone] = useState((defaultPhone || "").replace(/[^0-9]/g, ""));
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const pollRef = useRef(null);

  useEffect(() => () => clearInterval(pollRef.current), []);

  const requestCode = async () => {
    const digits = phone.replace(/[^0-9]/g, "");
    if (digits.length < 8) {
      toast.error("Enter the full number with country code, e.g. 91XXXXXXXXXX");
      return;
    }
    setBusy(true);
    setError(null);
    setCode("");
    try {
      const { data } = await api.post(`/sessions/${sessionId}/pair`, { phone: digits });
      setCode(data.pairing_code || "");
      setStatus("waiting");
      clearInterval(pollRef.current);
      pollRef.current = setInterval(async () => {
        try {
          const { data: s } = await api.get(`/sessions/${sessionId}/status`);
          setStatus(s.status);
          if (s.status === "connected") {
            clearInterval(pollRef.current);
            toast.success("Connected — same service, same API key");
            onConnected?.();
          } else if (["disconnected", "logged_out"].includes(s.status) && (s.error || s.error_label)) {
            setError(`${s.error_label || s.error}${s.error_code ? ` (code ${s.error_code})` : ""}`);
          }
        } catch {}
      }, 2500);
    } catch (e) {
      setError(formatErr(e?.response?.data?.detail) || "Could not get a pairing code");
    } finally {
      setBusy(false);
    }
  };

  const copy = () => {
    navigator.clipboard.writeText(code);
    toast.success("Copied");
  };

  return (
    <Modal title="Link with phone number" onClose={onClose}>
      <div data-testid="pair-code-modal" className="space-y-4">
        <p className="text-xs text-neutral-600 leading-relaxed">
          This re-links the <strong>same service</strong> — your API key, webhook and settings stay exactly as they are.
        </p>

        <div>
          <label className="font-mono text-[11px] uppercase tracking-widest text-neutral-500">
            WhatsApp number (with country code)
          </label>
          <div className="flex gap-2 mt-1">
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value.replace(/[^0-9]/g, ""))}
              placeholder="916370505556"
              className="flex-1 font-mono border border-neutral-300 sharp px-3 py-2 outline-none focus:border-[#1FA855] focus:ring-1 focus:ring-[#1FA855]"
              data-testid="pair-phone-input"
              disabled={busy}
            />
            <button
              onClick={requestCode}
              disabled={busy}
              className="btn-brand text-sm inline-flex items-center gap-2 disabled:opacity-60"
              data-testid="pair-get-code-btn"
            >
              {busy ? <Spinner size={14} className="animate-spin" /> : null}
              {code ? "New code" : "Get code"}
            </button>
          </div>
        </div>

        {error ? (
          <div className="flex items-start gap-2 text-xs text-red-800 bg-red-50 border border-red-200 px-3 py-2 sharp" data-testid="pair-error">
            <Warning size={14} weight="fill" className="shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        ) : null}

        {code ? (
          <div className="border-2 border-[#1FA855] sharp p-5 text-center" data-testid="pair-code-box">
            <p className="font-mono text-[11px] uppercase tracking-widest text-neutral-500">Your pairing code</p>
            <p className="font-display text-4xl tracking-[0.3em] mt-2 text-neutral-900" data-testid="pair-code-value">
              {code.slice(0, 4)}-{code.slice(4)}
            </p>
            <button onClick={copy} className="btn-ghost text-xs mt-3 inline-flex items-center gap-1" data-testid="pair-copy-btn">
              <Copy size={12} /> Copy
            </button>
            <ol className="font-mono text-[11px] text-neutral-600 list-decimal pl-5 space-y-1 text-left mt-4">
              <li>Open WhatsApp on the phone with this number</li>
              <li>Settings → Linked Devices → Link a device</li>
              <li>Tap “Link with phone number instead”</li>
              <li>Enter the 8-character code above</li>
            </ol>
            <p className="font-mono text-xs mt-4 inline-flex items-center gap-2 text-neutral-600" data-testid="pair-status">
              {status === "connected" ? (
                <>
                  <CheckCircle size={14} weight="fill" className="text-[#1FA855]" /> Connected
                </>
              ) : (
                <>
                  <Spinner size={14} className="animate-spin" /> Waiting for you to enter the code in WhatsApp…
                </>
              )}
            </p>
          </div>
        ) : null}

        <div className="flex justify-end">
          <button onClick={onClose} className="btn-ghost text-sm" data-testid="pair-close-btn">
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
