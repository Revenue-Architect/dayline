import type { Db } from "../db/pool.js";
import type { RealtimeHub } from "../core/realtime.js";
import type { SecretBox } from "../core/secrets.js";
import { TalonAdapter, discoverTalon, type TalonConfig } from "./adapters/talon/adapter.js";
import { fetchPairPayload, normaliseFingerprint, type PairPayload } from "./adapters/talon/pinned.js";
import { RuntimeSupervisor } from "./supervisor.js";
import { connectionIdOf, isPlaceholderSecret } from "./connections.js";
import { AppError } from "../core/errors.js";
import { log } from "../core/log.js";

/** The Talon on this server, from the environment (spec §8.0): what "Use the Talon on this server" connects to. */
export interface LocalTalon { talonHome?: string; url?: string }

interface Row { secret_ref: string; config: { mode?: "local" | "paired"; base_url?: string; tls_fingerprint?: string | null; label?: string | null } }

/** Dayline's device id on a Talon bridge: one credential per workspace, revocable with `talon mesh revoke`. */
export const deviceIdOf = (workspaceId: string) => "dayline-" + workspaceId;

/** Runtime connections by workspace (v0.1: one primary per workspace, ADR-012, FR-RT-1). */
export class RuntimeRegistry {
  private sups = new Map<string, RuntimeSupervisor>();
  /** Set by main: where turn ends go (approved proposals settle their outcome). */
  onTurnEnded?: (workspaceId: string, turnRef: string, status: "ok" | "error" | "interrupted" | "unknown", usage?: Record<string, number>) => void;
  /** Set by main: what the agent's runs are followed by (ADR-060). */
  onTurnStarted?: (workspaceId: string, session: string) => void;
  onStreamBack?: (workspaceId: string) => void;
  onUp?: (workspaceId: string) => void;
  constructor(private db: Db, private hub: RealtimeHub, private secrets: SecretBox, readonly local: LocalTalon = {}) {}

  get(workspaceId: string): RuntimeSupervisor | null { return this.sups.get(workspaceId) ?? null; }
  get hasLocal() { return !!(this.local.talonHome || this.local.url); }

  private async row(workspaceId: string): Promise<Row | null> {
    const r = await this.db.query<Row>("select secret_ref, config from runtime_connections where workspace_id=$1 and id=$2", [workspaceId, connectionIdOf(workspaceId)]);
    return r.rows[0] ?? null;
  }

  private async storedToken(workspaceId: string, secretRef: string): Promise<string | null> {
    if (isPlaceholderSecret(secretRef)) return null;
    return (await this.secrets.get<{ token: string | null }>(this.db, workspaceId, secretRef).catch(() => ({ token: null }))).token;
  }

  /** A rotated or upgraded credential is written over the old one before it is used (spec §8.1). */
  private saveToken = (workspaceId: string, secretRef: string) => (token: string) => this.secrets.replace(this.db, workspaceId, secretRef, { token });

  private async run(workspaceId: string, cfg: TalonConfig) {
    await this.sups.get(workspaceId)?.stop();
    const sup = new RuntimeSupervisor(workspaceId, connectionIdOf(workspaceId), new TalonAdapter(cfg), this.db, this.hub, (ws, ref, status, usage) => this.onTurnEnded?.(ws, ref, status, usage),
      { turnStarted: (ws, session) => this.onTurnStarted?.(ws, session), streamBack: (ws) => this.onStreamBack?.(ws), up: (ws) => this.onUp?.(ws) });
    this.sups.set(workspaceId, sup);
    await sup.start();
    return sup;
  }

  private async upsert(workspaceId: string, label: string, config: Record<string, unknown>, secretRef: string) {
    await this.db.query(
      `insert into runtime_connections(workspace_id,id,type,label,config,secret_ref,status,bridge_protocol) values ($1,$2,'talon',$3,$4,$5,'connecting',1)
       on conflict (workspace_id,id) do update set type='talon', label=excluded.label, config=excluded.config, secret_ref=excluded.secret_ref, bridge_protocol=1, last_error=null`,
      [workspaceId, connectionIdOf(workspaceId), label, JSON.stringify(config), secretRef]);
  }

  /** Boot: a Talon paired from Settings wins over the one on this server, so a restart keeps the person's choice. */
  async start(workspaceId: string): Promise<RuntimeSupervisor | null> {
    const row = await this.row(workspaceId);
    if (row?.config.mode === "paired" && row.config.base_url) {
      const token = await this.storedToken(workspaceId, row.secret_ref);
      return this.run(workspaceId, { baseUrl: row.config.base_url, token, fingerprint: row.config.tls_fingerprint ?? null, deviceId: deviceIdOf(workspaceId), onToken: this.saveToken(workspaceId, row.secret_ref) });
    }
    return this.hasLocal ? this.ensureTalon(workspaceId) : null;
  }

  /** v0.1 founder topology (spec §8.0): Talon on the same host, found via TALON_HOME or URL. */
  async ensureTalon(workspaceId: string, opts: LocalTalon = this.local): Promise<RuntimeSupervisor> {
    const discovered = opts.talonHome ? await discoverTalon(opts.talonHome) : null;
    // Beside Talon in its own container (compose), the token still comes from Talon's home on the shared
    // volume, but the bridge is dialled at its service address (DAYLINE_TALON_URL), not 127.0.0.1.
    const base: TalonConfig = discovered
      ? (opts.url ? { ...discovered, baseUrl: opts.url, fixedUrl: true } : discovered)
      : { baseUrl: opts.url ?? "http://127.0.0.1:19880", token: null, talonHome: opts.talonHome ?? null };
    const row = await this.row(workspaceId);
    const fromPaired = row?.config.mode === "paired" ? row : null;
    let secretRef = row?.secret_ref;
    // Coming back from a paired Talon: the local one gets a secret of its own, and the paired credential is
    // kept untouched until the local Talon answers, so a local Talon that is down loses nothing (Fable review, 7).
    if (!secretRef || isPlaceholderSecret(secretRef) || fromPaired) secretRef = await this.secrets.put(this.db, workspaceId, "runtime.talon", { token: null });
    const own = fromPaired ? null : await this.storedToken(workspaceId, secretRef);
    const cfg: TalonConfig = { ...base, token: own?.startsWith("tdc1.") ? own : base.token, sharedToken: discovered?.token ?? null, deviceId: deviceIdOf(workspaceId), onToken: this.saveToken(workspaceId, secretRef) };
    await this.upsert(workspaceId, "Talon", { mode: "local", base_url: cfg.baseUrl, talon_home: cfg.talonHome ?? null, bridge_protocol: 1 }, secretRef);
    const sup = await this.run(workspaceId, cfg);
    log.info("talon connection configured", { baseUrl: cfg.baseUrl, discovered: !!discovered, state: sup.health.state });
    if (fromPaired && sup.health.state === "down") {
      // The local Talon didn't answer: go back to the paired one, with its own credential, as it was.
      log.warn("local talon did not answer; keeping the paired connection", { baseUrl: cfg.baseUrl });
      await this.upsert(workspaceId, "Talon", fromPaired.config, fromPaired.secret_ref);
      return (await this.start(workspaceId)) ?? sup;
    }
    return sup;
  }

  /**
   * Pair a Talon on another machine (spec §8.1 remote). The unbound credential from the pairing link is bound
   * to Dayline's device id at once (it lapses unused), and only a credential that then works is stored.
   * The connection it replaces keeps running if pairing fails.
   */
  async pairTalon(workspaceId: string, p: PairPayload) {
    let issued = null as string | null;
    const probe = new TalonAdapter({ baseUrl: p.url, token: p.token, fingerprint: p.fingerprint ?? null, deviceId: deviceIdOf(workspaceId), onToken: async (t) => { issued = t; } });
    try {
      const h = await probe.pair();
      if (h.state === "down") throw new AppError("RUNTIME_UNAVAILABLE", h.lastError ?? `Talon at ${p.url} is not answering`);
    } finally { await probe.close(); }
    if (!issued) throw new AppError("RUNTIME_PROTOCOL", "Talon did not issue Dayline its own credential");
    const row = await this.row(workspaceId);
    let secretRef = row?.secret_ref;
    if (!secretRef || isPlaceholderSecret(secretRef)) secretRef = await this.secrets.put(this.db, workspaceId, "runtime.talon", { token: issued });
    else await this.secrets.replace(this.db, workspaceId, secretRef, { token: issued });
    const label = p.label ? `Talon (${p.label})`.slice(0, 80) : "Talon";
    await this.upsert(workspaceId, label, { mode: "paired", base_url: p.url, tls_fingerprint: p.fingerprint ?? null, label: p.label ?? null, bridge_protocol: 1 }, secretRef);
    const sup = await this.run(workspaceId, { baseUrl: p.url, token: issued, fingerprint: p.fingerprint ?? null, deviceId: deviceIdOf(workspaceId), onToken: this.saveToken(workspaceId, secretRef) });
    log.info("talon paired", { baseUrl: p.url, pinned: !!p.fingerprint, state: sup.health.state });
    return sup;
  }

  /** Pair from what the person gave Settings: a pairing link, or the bridge address, token and optional certificate fingerprint. */
  async pairFrom(workspaceId: string, from: { link: string } | { url: string; token: string; fingerprint?: string }) {
    const p = "link" in from ? await fetchPairPayload(from.link)
      : { url: from.url.replace(/\/+$/, ""), token: from.token.trim(), fingerprint: from.fingerprint?.trim() ? normaliseFingerprint(from.fingerprint) : undefined };
    if (p.fingerprint !== undefined && p.fingerprint.length !== 64) throw new AppError("VALIDATION", "The certificate fingerprint should be 64 hex characters (SHA-256).");
    return this.pairTalon(workspaceId, p);
  }

  async stopAll() { for (const s of this.sups.values()) await s.stop(); }
}
