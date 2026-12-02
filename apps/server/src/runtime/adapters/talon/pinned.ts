import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { AppError } from "../../../core/errors.js";

/**
 * Talon's bridge serves https with its own self-signed certificate. Clients never chain-validate it; they
 * pin its SHA-256 fingerprint (lowercase hex of the DER) and refuse any other (spec §8.1; talon bridge/tls.ts).
 */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const fingerprintOf = (sock: TLSSocket) => {
  const raw = sock.getPeerCertificate()?.raw;
  return raw ? createHash("sha256").update(raw).digest("hex") : null;
};

/** Normalise "AA:BB:…" or hex to lowercase hex. */
export const normaliseFingerprint = (fp: string) => fp.replace(/[^0-9a-f]/gi, "").toLowerCase();

/**
 * An undici dispatcher that opens TLS without CA checks and accepts the connection only when the peer
 * certificate matches `pin`. With `pin` null it accepts any certificate and reports what it saw through
 * `seen` (used once, to read a pairing link before its fingerprint is known).
 */
function pinnedAgent(pin: string | null, seen?: (fp: string | null) => void) {
  return new Agent({
    connect: (opts, cb) => {
      let done = false;
      const finish = (err: Error | null, sock: TLSSocket | null) => { if (!done) { done = true; cb(err, sock as never); } };
      const host = opts.hostname;
      const sock = tlsConnect({ host, port: Number(opts.port) || 443, servername: isIP(host) ? undefined : (opts.servername || host), rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] });
      sock.once("secureConnect", () => {
        const fp = fingerprintOf(sock);
        seen?.(fp);
        if (pin && fp !== pin) { sock.destroy(); return finish(new AppError("RUNTIME_UNAVAILABLE", "Talon's certificate does not match the pinned fingerprint (pair again)"), null); }
        finish(null, sock);
      });
      sock.once("error", (e) => finish(e, null));
    },
  });
}

/** fetch for one Talon bridge: pinned when it is https with a known fingerprint, plain otherwise. */
export function talonFetch(fingerprint: string | null | undefined): Fetch {
  if (!fingerprint) return (url, init) => fetch(url, init);
  const dispatcher = pinnedAgent(normaliseFingerprint(fingerprint));
  return (url, init) => undiciFetch(url, { ...(init as object), dispatcher } as never) as unknown as Promise<Response>;
}

export interface PairPayload { url: string; token: string; fingerprint?: string; label?: string }

/**
 * Collect a one-time `/pair` grant as JSON (an HTML fetch would spend it, 04a §1). The grant is the only
 * authorisation, so its certificate cannot be pinned in advance: the payload names the fingerprint, and the
 * certificate this very response came over must match it.
 */
export async function fetchPairPayload(link: string): Promise<PairPayload> {
  let u: URL;
  try { u = new URL(link.trim()); } catch { throw new AppError("VALIDATION", "That isn't a link. Paste the whole pairing link Talon gave you."); }
  if (!/^https?:$/.test(u.protocol) || u.pathname !== "/pair" || !u.searchParams.get("grant")) throw new AppError("VALIDATION", "That isn't a Talon pairing link (it should end in /pair?grant=…).");
  u.searchParams.set("format", "json");
  let seen = null as string | null;
  let res: Response;
  try {
    res = u.protocol === "https:"
      ? await (undiciFetch(u.toString(), { headers: { accept: "application/json" }, dispatcher: pinnedAgent(null, (fp) => { seen = fp; }), signal: AbortSignal.timeout(15_000) } as never) as unknown as Promise<Response>)
      : await fetch(u, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new AppError("RUNTIME_UNAVAILABLE", `Dayline can't reach ${u.host}. Check the address is reachable from this server.`, { cause: String(e) }, true);
  }
  if (res.status === 404) throw new AppError("VALIDATION", "Talon says this pairing link is unknown, expired or already used. Make a new one.");
  if (!res.ok) throw new AppError("RUNTIME_PROTOCOL", `Talon answered the pairing link with HTTP ${res.status}`);
  const p = (await res.json()) as Partial<PairPayload>;
  if (typeof p.url !== "string" || typeof p.token !== "string") throw new AppError("RUNTIME_PROTOCOL", "Talon's pairing reply is missing the bridge address or token");
  const fp = p.fingerprint ? normaliseFingerprint(p.fingerprint) : undefined;
  if (u.protocol === "https:" && fp && seen !== fp) throw new AppError("RUNTIME_UNAVAILABLE", "The pairing link's certificate does not match the one it names. Don't pair over this network.");
  return { url: p.url.replace(/\/+$/, ""), token: p.token, fingerprint: fp, label: p.label };
}
