import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import type { ActivityEntry, AgentRun, CapabilityDescriptor, HealthReport, HeartbeatConfig, MemoryItem, Page, RuntimeAdapter, RuntimeEvent, RuntimeMessage, RuntimeSession, SkillInfo, TurnRequest } from "@dayline/contracts";
import { AppError } from "../../../core/errors.js";
import { log } from "../../../core/log.js";
import { normaliseFingerprint, talonFetch, type Fetch } from "./pinned.js";

/** What went wrong on the wire: `code` says whether a connection was made at all (runtime/wake.ts). */
const failure = (e: unknown) => ({ cause: String(e), code: (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code ?? null });

/** Talon native bridge v1 (spec §8; appendix 04a Part 1). Loopback, open mode or bearer. */
export interface TalonConfig {
  baseUrl: string; token?: string | null; talonHome?: string | null;
  /** The address was set explicitly (compose); discovery refreshes only the token. */ fixedUrl?: boolean;
  /** SHA-256 of the bridge certificate (lowercase hex). Set for a paired Talon on another machine: every request is pinned to it. */
  fingerprint?: string | null;
  /** Dayline's own device id on this bridge (`dayline-<workspace>`): the shared token is traded for a credential bound to it. */
  deviceId?: string;
  /** The bridge's shared token from the discovery file (co-located only): where a revoked Dayline credential starts again. */
  sharedToken?: string | null;
  /** Called with a new Dayline credential (upgrade or rotation) before it is used, so it is stored first (spec §8.1). */
  onToken?: (token: string) => Promise<void>;
}

/** What `GET /auth/whoami` says about a bearer (04a Part 1 §1). */
interface WhoAmI { ok: boolean; kind: "open" | "shared" | "device"; scopes: string[]; deviceId?: string | null; action?: "upgrade" | "rotate" }

interface ClientChat { id: string; title: string | null; createdAt?: number; lastActive?: number; preview?: string }
interface ClientMessage { id: string | number; chatId: string; role: "user" | "assistant" | "system"; text: string; ts: number; tools?: { id: string; name: string; input?: unknown; error?: string; output?: unknown }[]; attachments?: { path: string; name: string; size?: number; mimeType: string; url?: string }[] }

/** The blocks Dayline puts before a turn for the agent (screen context, an approval): the person sees only their text. */
const CONTEXT_FENCE = /^```dayline_(?:context|approval)\n[\s\S]*?\n```\n\n?/;
export const stripContext = (t: string) => t.replace(CONTEXT_FENCE, "");
const iso = (ms?: number | null) => (ms ? new Date(ms).toISOString() : null);

/** Talon's wire shapes for the Agent screen (talon src/frontend/native/protocol.ts). */
interface MemoryRowWire { id: number; kind: string; subject: string; key?: string; text: string; trust: string; confidence: number; pinned: boolean; hitCount: number; createdAt: number; lastSeenAt: number }
interface LogEntryWire { ts: number; level: string; component?: string; msg: string; err?: string; stack?: string }
interface ConfigWire { heartbeat?: boolean; heartbeatIntervalMinutes?: number; health?: { uptimeMs?: number } }

const memoryItem = (r: MemoryRowWire): MemoryItem => ({
  id: String(r.id), text: r.text, kind: r.kind, subject: r.subject, key: r.key, trust: r.trust, confidence: r.confidence,
  pinned: r.pinned, hits: r.hitCount, createdAt: iso(r.createdAt), lastSeenAt: iso(r.lastSeenAt),
});
const heartbeatOf = (c: ConfigWire): HeartbeatConfig => ({ enabled: !!c.heartbeat, intervalMinutes: c.heartbeatIntervalMinutes ?? 60, minIntervalMinutes: 5, uptimeMs: c.health?.uptimeMs });
const LEVEL: Record<string, ActivityEntry["level"]> = { trace: "debug", debug: "debug", info: "info", warn: "warn", error: "error", fatal: "error" };
/** Where Talon writes each kind of background run's transcript, under TALON_HOME/workspace/logs. */
const RUN_DIR = { heartbeat: "heartbeats", cron: "jobs", dream: "dreams" } as const;
const transcriptRef = (kind: AgentRun["kind"], text: string) => {
  const m = /log: (.+\.md)\s*$/.exec(text);
  return m ? `${RUN_DIR[kind]}/${m[1]!.split(/[\\/]/).pop()}` : undefined;
};
const firstLine = (e: ActivityEntry) => e.detail?.split("\n")[0] || e.text;

/**
 * Background runs from Talon's log lines (talon core/background/heartbeat/scheduler.ts and agent.ts, cron, dream).
 * Log wording is not a versioned contract, so this is best effort; the raw log still shows every line (founder, 2026-11-30).
 */
function pairRuns(entries: ActivityEntry[], o?: { since?: string }): AgentRun[] {
  const runs: AgentRun[] = [];
  const open = new Map<string, AgentRun>();
  const start = (key: string, run: AgentRun) => {
    const prev = open.get(key);
    if (prev) { prev.status = "failed"; prev.error ??= "No end in the log (Talon may have restarted)"; }
    open.set(key, run); runs.push(run);
  };
  const end = (key: string, e: ActivityEntry, ok: boolean, kind: AgentRun["kind"]) => {
    const run = open.get(key);
    if (!run) return;
    open.delete(key);
    run.status = ok ? "ok" : "failed"; run.endedAt = e.at;
    // Talon logs a failure as one error line ("Heartbeat #21 failed (auto)" with err and stack): its error is the run's.
    if (!ok && e.detail) run.error ??= firstLine(e);
    run.transcript = transcriptRef(kind, e.text);
  };
  for (const e of entries) {
    let m: RegExpExecArray | null;
    if (e.source === "heartbeat") {
      if ((m = /^(?:Force-)?[Tt]riggering heartbeat #(\d+)/.exec(e.text))) start("heartbeat", { id: `heartbeat-${e.id}`, kind: "heartbeat", label: `Heartbeat #${m[1]}`, startedAt: e.at, status: "running" });
      else if (/^Heartbeat #\d+ complete/.test(e.text)) end("heartbeat", e, true, "heartbeat");
      else if (/^Heartbeat #\d+ failed/.test(e.text)) end("heartbeat", e, false, "heartbeat");
      else if (e.level === "error" && open.get("heartbeat")) open.get("heartbeat")!.error = firstLine(e);
    } else if (e.source === "dream") {
      if (/^Triggering memory consolidation/.test(e.text)) start("dream", { id: `dream-${e.id}`, kind: "dream", label: "Memory consolidation", startedAt: e.at, status: "running" });
      else if (/^Memory consolidation complete/.test(e.text)) end("dream", e, true, "dream");
      else if (/consolidation failed/i.test(e.text)) end("dream", e, false, "dream");
      else if (e.level === "error" && open.get("dream")) open.get("dream")!.error = firstLine(e);
    } else if (e.source === "cron") {
      if ((m = /^Executing "([^"]+)" \[([^\]]+)\]/.exec(e.text))) start(`cron:${m[2]}`, { id: `cron-${e.id}`, kind: "cron", label: m[1]!, startedAt: e.at, status: "running" });
      else if ((m = /^Executed "[^"]+" \[([^\]]+)\]/.exec(e.text))) end(`cron:${m[1]}`, e, true, "cron");
      else if ((m = /\[([^\]]+)\]/.exec(e.text)) && (e.level === "error" || /\bfail/i.test(e.text)) && open.get(`cron:${m[1]}`)) {
        open.get(`cron:${m[1]}`)!.error = firstLine(e);
        end(`cron:${m[1]}`, e, false, "cron");
      }
    }
  }
  // A run still open from before Talon last started was cut off by the restart (Fable QA: "Running" for hours).
  const since = o?.since ? Date.parse(o.since) : NaN;
  for (const run of open.values()) {
    if (Date.parse(run.startedAt) < since) { run.status = "failed"; run.error ??= "Cut off when Talon restarted"; }
  }
  return runs.reverse();
}

/** Read Talon's discovery file to find the bridge and its token (co-located host, spec §8.1). */
export async function discoverTalon(talonHome: string): Promise<TalonConfig | null> {
  try {
    const d = JSON.parse(await readFile(join(talonHome, "native-bridge.json"), "utf8")) as { host: string; port: number; scheme: string; token: string | null };
    // The bridge's self-signed certificate sits beside it: pin it, so trust never depends on when Dayline started.
    const pem = d.scheme === "https" ? await readFile(join(talonHome, "keys", "bridge-cert.pem"), "utf8").catch(() => null) : null;
    const fingerprint = pem ? normaliseFingerprint(new X509Certificate(pem).fingerprint256) : null;
    return { baseUrl: `${d.scheme}://${d.host === "0.0.0.0" ? "127.0.0.1" : d.host}:${d.port}`, token: d.token, talonHome, ...(fingerprint ? { fingerprint } : {}) };
  } catch { return null; }
}

export class TalonAdapter implements RuntimeAdapter {
  readonly type = "talon";
  private listeners = new Set<(e: RuntimeEvent) => void>();
  private abort: AbortController | null = null;
  private stopped = false;
  private backoff = 1000;
  private f: Fetch;
  /** Which kind of credential Dayline holds on this bridge, once connected. */
  credential: WhoAmI["kind"] | null = null;
  /** Talon refused the credential and there is no shared token to start again from: stop presenting it (the bridge locks an address out after 20 failures). */
  private refused = false;
  private about: { name?: string; backend?: string; model?: string } = {};
  /** Chats whose turn ended in an error, until Talon's own turn_end for it arrives. */
  private failedTurns = new Set<string>();
  /** The credential's bridge scopes (`GET /auth/whoami`); null in open mode or on the shared token, which hold every scope. */
  private scopes: string[] | null = null;
  /** May this connection change the agent's settings and read its log (Talon's `operator` scope)? */
  private get operator() { return !this.scopes || this.scopes.includes("operator"); }
  constructor(private cfg: TalonConfig) { this.f = talonFetch(cfg.fingerprint); }

  /** Where this connection points and how it authenticates (Settings, FR-AG-1). Never the token. */
  connectionInfo() {
    return { mode: this.cfg.talonHome ? "local" as const : "paired" as const, baseUrl: this.cfg.baseUrl, credential: this.credential, deviceId: this.credential === "device" ? this.cfg.deviceId ?? null : null, fingerprint: this.cfg.fingerprint ?? null, refused: this.refused };
  }

  private headers(json = false): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.cfg.token) h.authorization = `Bearer ${this.cfg.token}`;
    if (json) h["content-type"] = "application/json";
    return h;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    // A refused credential is never presented again: the bridge locks an address out after 20 failures (spec §8.1).
    if (this.refused) throw new AppError("RUNTIME_UNAVAILABLE", "Talon refused Dayline's credentials (pair again)");
    let res: Response;
    try {
      res = await this.f(this.cfg.baseUrl + path, { method, headers: this.headers(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw new AppError("RUNTIME_UNAVAILABLE", `Talon is not reachable at ${this.cfg.baseUrl}`, failure(e), true);
    }
    // A 403 naming a scope is a credential that works but may not do this (an operator route), not a revoked one.
    if (res.status === 403 && /lacks the .*scope/i.test(await res.clone().text())) throw new AppError("FORBIDDEN", "This connection can read the agent's settings but not change them");
    if (res.status === 401 || res.status === 403) throw new AppError("RUNTIME_UNAVAILABLE", "Talon refused Dayline's credentials (pair again)", { status: res.status });
    if (res.status === 400) throw new AppError("VALIDATION", ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Talon refused the request");
    if (res.status === 404) throw new AppError("NOT_FOUND", "Talon: not found");
    if (!res.ok) throw new AppError("RUNTIME_PROTOCOL", `Talon returned HTTP ${res.status}`, { body: (await res.text()).slice(0, 300) });
    return (await res.json()) as T;
  }

  async describe(): Promise<CapabilityDescriptor[]> {
    return [
      { id: "chat.sessions", version: 1, ops: ["list", "search", "create", "rename", "delete", "reset"], limits: { "list.paginated": false, deleteMode: "soft" } },
      { id: "chat.history", version: 1, ops: ["read", "read.paginate", "read.tools", "read.attachments", "search"], limits: { maxPage: 500 } },
      { id: "chat.messaging", version: 1, ops: ["send", "send.attachments.image", "send.attachments.file", "commands.list"] },
      { id: "chat.streaming", version: 1, ops: ["delta.text", "delta.reasoning", "tool.lifecycle", "reconnect.inflight_tools", "fanout"] },
      { id: "chat.turn_control", version: 1, ops: ["interrupt", "queue.single_coalesced", "queue.edit", "queue.cancel"] },
      { id: "files", version: 1, ops: ["upload.binary", "download.media", "agent_deliver.image"], limits: { maxUploadMiB: 512 } },
      { id: "models", version: 1, ops: ["list", "switch.session", "switch.global", "effort.session"] },
      { id: "heartbeat", version: 1, ops: ["config.read", ...(this.operator ? ["config.write"] : [])], limits: { minIntervalMinutes: 5 } },
      { id: "triggers.inbound", version: 1, ops: ["wake.chat_message"] },
      { id: "mcp.registration", version: 1, ops: ["stdio", "background_visible"] },
      { id: "skills", version: 1, ops: ["list", ...(this.operator ? ["toggle"] : []), ...(this.cfg.talonHome ? ["get"] : [])] },
      { id: "memory", version: 1, ops: ["list", "search", "why"], limits: { maxPage: 100 } },
      { id: "profile", version: 1, ops: ["get"] },
      // Talon keeps its log operator-only ("command lines, paths and device output"); transcripts are files on its host.
      ...(this.operator ? [{ id: "activity" as const, version: 1, ops: ["list", "runs", ...(this.cfg.talonHome ? ["transcript"] : [])], limits: { maxItems: 1000 } }] : []),
    ];
  }

  /** Re-read Talon's discovery file (address and token): it changes when Talon restarts. */
  private async rediscover() {
    if (!this.cfg.talonHome) return;
    const d = await discoverTalon(this.cfg.talonHome);
    if (!d) return;
    // Our own credential outlives restarts; only the shared token and the address come from the file.
    const own = !!this.cfg.token?.startsWith("tdc1.") && this.cfg.token !== d.token;
    this.cfg = { ...this.cfg, sharedToken: d.token, token: own ? this.cfg.token : d.token, baseUrl: this.cfg.fixedUrl ? this.cfg.baseUrl : d.baseUrl };
    const pin = this.cfg.baseUrl.startsWith("https:") ? d.fingerprint ?? null : null;
    if (pin !== (this.cfg.fingerprint ?? null)) { this.cfg.fingerprint = pin; this.f = talonFetch(pin); }
  }

  private async whoami(token: string): Promise<WhoAmI | null> {
    let res: Response;
    try { res = await this.f(this.cfg.baseUrl + "/auth/whoami", { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }); }
    catch (e) { throw new AppError("RUNTIME_UNAVAILABLE", `Talon is not reachable at ${this.cfg.baseUrl}`, failure(e), true); }
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) throw new AppError("RUNTIME_PROTOCOL", `Talon returned HTTP ${res.status} for whoami`);
    return (await res.json()) as WhoAmI;
  }

  /**
   * Spec §8.1: open mode needs nothing (an upgrade there answers 409). A shared token is traded once for
   * Dayline's own revocable credential; a credential Talon asks to rotate is rotated. The new token is
   * stored before it is used. A revoked credential on this host starts again from the shared token.
   */
  private async authenticate() {
    if (this.refused) throw new AppError("RUNTIME_UNAVAILABLE", "Talon refused Dayline's credentials (pair again)");
    if (!this.cfg.token) { this.credential = "open"; return; }
    let who = await this.whoami(this.cfg.token);
    if (!who && this.cfg.sharedToken && this.cfg.token !== this.cfg.sharedToken) {
      log.warn("talon refused dayline's credential; starting again from the shared token");
      this.cfg.token = this.cfg.sharedToken;
      who = await this.whoami(this.cfg.token);
    }
    if (!who) { this.refused = true; throw new AppError("RUNTIME_UNAVAILABLE", "Talon refused Dayline's credentials (pair again)"); }
    this.credential = who.kind;
    this.scopes = who.kind === "device" ? who.scopes : null;
    const id = this.cfg.deviceId;
    if (!id) return;
    if (who.kind === "shared") {
      try { await this.adopt(await this.call<{ token: string }>("POST", "/auth/upgrade", { deviceId: id, client: "companion", scopes: ["client", "operator"] })); }
      catch (e) { log.warn("talon credential upgrade failed; staying on the shared token", { err: String(e) }); }
    } else if (who.kind === "device" && (who.action === "rotate" || !who.deviceId)) {
      // Rotation, or binding an unbound pairing credential to this device: the same call (talon credentials/upgrade.ts).
      await this.adopt(await this.call<{ token: string }>("POST", "/auth/upgrade", { deviceId: id }));
    }
  }

  private async adopt(r: { token: string }) {
    if (!r.token?.startsWith("tdc1.")) throw new AppError("RUNTIME_PROTOCOL", "Talon's upgrade reply has no credential");
    await this.cfg.onToken?.(r.token);
    this.cfg.token = r.token;
    this.credential = "device";
  }

  /** Pairing (spec §8.1 remote): bind the unbound credential now, before it lapses, and prove the bound one works. */
  async pair(): Promise<HealthReport> {
    await this.authenticate();
    if (this.credential !== "device") throw new AppError("RUNTIME_PROTOCOL", "Talon did not issue Dayline its own credential");
    return this.health();
  }

  /** FR-AG-1 (profile@1 op get): the agent's name, backend and model, from the bridge's authenticated /health. */
  profile = { get: async () => { if (!this.about.model && !this.about.backend) await this.health(); return { type: this.type, ...this.about }; } };

  async connect() {
    await this.rediscover();
    await this.authenticate();
    const h = await this.health();
    if (h.state === "down") throw new AppError("RUNTIME_UNAVAILABLE", h.lastError ?? "Talon is not running");
    this.startStream();
    return { detectedVersion: h.version };
  }

  async health(): Promise<HealthReport> {
    const t0 = Date.now();
    try {
      const r = await this.f(this.cfg.baseUrl + "/health", { headers: this.refused ? {} : this.headers(), signal: AbortSignal.timeout(5000) });
      const j = (await r.json()) as { ok?: boolean; protocol?: number; backend?: string; model?: string; botName?: string };
      if (j.model || j.backend) this.about = { name: j.botName, backend: j.backend, model: j.model };
      return { state: j.ok ? "up" : "degraded", latencyMs: Date.now() - t0, version: j.protocol ? `bridge-v${j.protocol}` : null, lastError: j.ok ? undefined : "unhealthy" };
    } catch (e) {
      return { state: "down", latencyMs: null, version: null, lastError: `Talon not reachable at ${this.cfg.baseUrl}` };
    }
  }

  async close() { this.stopped = true; this.abort?.abort(); }

  async listSessions(q: { search?: string }): Promise<Page<RuntimeSession>> {
    const { chats } = await this.call<{ chats: ClientChat[] }>("GET", "/chats");
    const items = chats
      .filter((c) => !q.search || (c.title ?? "").toLowerCase().includes(q.search.toLowerCase()))
      .map((c) => ({ id: c.id, title: c.title, lastActivityAt: iso(c.lastActive), preview: c.preview ? stripContext(c.preview) : null }));
    return { items, nextCursor: null };
  }

  async getHistory(sessionId: string, q: { before?: string; limit?: number }): Promise<Page<RuntimeMessage>> {
    const p = new URLSearchParams({ chatId: sessionId, limit: String(q.limit ?? 100) });
    if (q.before) p.set("before", q.before);
    const { messages } = await this.call<{ messages: ClientMessage[] }>("GET", `/history?${p}`);
    const items = messages.map((m) => this.toMessage(m));
    return { items, nextCursor: messages.length && messages.length >= (q.limit ?? 100) ? String(messages[0]!.id) : null };
  }

  async createSession(o: { title?: string }): Promise<RuntimeSession> {
    // Always titled: Talon would otherwise auto-title from the first message, context fence included (spec §6.1).
    const { chat } = await this.call<{ chat: ClientChat }>("POST", "/chats", { title: o.title?.trim() || "New chat" });
    return { id: chat.id, title: chat.title, lastActivityAt: iso(chat.lastActive) };
  }

  async renameSession(id: string, title: string) { await this.call("POST", "/chats/rename", { chatId: id, title }); }

  async deleteSession(id: string) {
    await this.interrupt(id).catch(() => {});
    await this.call("POST", "/chats/delete", { chatId: id });
  }

  async sendTurn(t: TurnRequest) {
    const text = t.context ? "```dayline_context\n" + t.context + "\n```\n\n" + t.text : t.text;
    const attachments = t.attachments?.map((a) => ({ path: a.ref }));
    await this.call("POST", "/send", { chatId: t.runtimeSessionId, text, ...(attachments?.length ? { attachments } : {}) });
    return { turnRef: null, accepted: true }; // 202 without a turn id: events are chat-scoped (spec §8.3)
  }

  async interrupt(sessionId: string) {
    await this.call("POST", "/queue", { chatId: sessionId, text: "" }).catch(() => {}); // else the queued follow-up fires (04a §7)
    await this.call("POST", "/chats/interrupt", { chatId: sessionId });
  }

  async queue(sessionId: string, text: string) { await this.call("POST", "/queue", { chatId: sessionId, text }); }

  subscribe(h: (e: RuntimeEvent) => void) { this.listeners.add(h); return () => { this.listeners.delete(h); }; }

  async upload(data: Uint8Array, meta: { name: string; mime: string }) {
    if (this.refused) throw new AppError("RUNTIME_UNAVAILABLE", "Talon refused Dayline's credentials (pair again)");
    let res: Response;
    try { res = await this.f(`${this.cfg.baseUrl}/upload?filename=${encodeURIComponent(meta.name)}`, { method: "POST", headers: { ...this.headers(), "content-type": meta.mime }, body: data, signal: AbortSignal.timeout(120_000) }); }
    catch (e) { throw new AppError("RUNTIME_UNAVAILABLE", `Talon is not reachable at ${this.cfg.baseUrl}`, failure(e), true); }
    if (!res.ok) throw new AppError("RUNTIME_PROTOCOL", `Talon upload failed (${res.status})`);
    const j = (await res.json()) as { attachment?: { path: string }; path?: string };
    return { ref: j.attachment?.path ?? j.path ?? "" };
  }

  /** A history attachment's ref is Talon's own relative media path (`/media?id=…`); anything else is a media id. */
  fetchMedia(ref: string) {
    if (this.refused) return Promise.reject(new AppError("RUNTIME_UNAVAILABLE", "Talon refused Dayline's credentials (pair again)"));
    const path = ref.startsWith("/media?") ? ref : `/media?id=${encodeURIComponent(ref)}`;
    return this.f(this.cfg.baseUrl + path, { headers: this.headers(), signal: AbortSignal.timeout(60_000) })
      .catch((e) => { throw new AppError("RUNTIME_UNAVAILABLE", `Talon is not reachable at ${this.cfg.baseUrl}`, failure(e), true); });
  }

  /** Talon's public bridge routes, all `client` scope (talon src/frontend/native/bridge/routes/models.ts). */
  models = {
    list: async (sessionId: string) => {
      const r = await this.call<{ active: string; models: { id: string; displayName: string; provider: string; reasoning: boolean }[] }>("GET", `/models?chatId=${encodeURIComponent(sessionId)}`);
      return { active: r.active, models: r.models.map((m) => ({ id: m.id, name: m.displayName || m.id, provider: m.provider, reasoning: m.reasoning })) };
    },
    set: async (sessionId: string, model: string) => { await this.call("POST", "/model", { chatId: sessionId, model }); },
    effort: (sessionId: string) => this.call<{ active: string; levels: string[] }>("GET", `/effort?chatId=${encodeURIComponent(sessionId)}`),
    setEffort: async (sessionId: string, effort: string) => { await this.call("POST", "/effort", { chatId: sessionId, effort }); },
  };

  /** The slash commands Talon's /send answers itself (GET /commands, `client` scope). */
  async listCommands() {
    const { commands } = await this.call<{ commands: { name: string; description: string; args?: string; admin?: boolean }[] }>("GET", "/commands");
    return commands;
  }

  async searchMessages(q: string) {
    const { results } = await this.call<{ results: { chatId: string; chatTitle: string; message: ClientMessage }[] }>("GET", `/search?q=${encodeURIComponent(q)}`);
    return results.map((r) => { const m = this.toMessage(r.message); return { sessionId: r.chatId, sessionTitle: r.chatTitle || null, messageId: m.id, role: m.role, text: m.text, createdAt: m.createdAt }; });
  }

  mcp = {
    manualInstructions: (endpoint: { url: string; token: string }) => JSON.stringify({
      plugins: [{ name: "dayline", command: process.execPath, args: ["<dayline>/packages/mcp-stdio/bin.mjs"], env: { DAYLINE_MCP_URL: endpoint.url, DAYLINE_MCP_TOKEN: endpoint.token } }],
      openaiBackgroundTools: "append \"dayline-tools\" (or set [\"dayline-tools\"] if it is \"lean\" or unset)",
    }, null, 2),
    /**
     * Best effort: Talon caches each MCP server's tool list until a plugin reload (talon
     * src/core/mcp-hub/children.ts), so after a module toggle ask its gateway to reload plugins. The
     * gateway port is in TALON_HOME/talon.pid. Correctness never depends on this: a call to a turned-off
     * module is refused by Dayline whatever the agent has cached.
     */
    reload: async () => {
      if (!this.cfg.talonHome) return;
      const rec = JSON.parse(await readFile(join(this.cfg.talonHome, "talon.pid"), "utf8")) as { port?: number };
      if (!rec.port) return;
      // The gateway's own bearer token, as Talon's CLI sends it (talon src/cli/daemon-api.ts). Read, never logged.
      const gatewayToken = (await readFile(join(this.cfg.talonHome, "keys", "gateway-token"), "utf8").catch(() => "")).trim();
      const res = await fetch(`http://127.0.0.1:${rec.port}/plugins/reload`, {
        method: "POST", body: "{}", signal: AbortSignal.timeout(15_000),
        headers: { "content-type": "application/json", ...(gatewayToken ? { authorization: `Bearer ${gatewayToken}` } : {}) },
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!body.ok) throw new AppError("RUNTIME_PROTOCOL", body.error ?? `plugin reload answered ${res.status}`);
    },
  };

  /** Skills (talon routes/daemon.ts): the list for any client, on/off for an operator; the text is a file on Talon's host. */
  skills = {
    list: async (): Promise<SkillInfo[]> => {
      const { skills } = await this.call<{ skills: { name: string; description: string; enabled: boolean }[] }>("GET", "/skills");
      return skills.map((s) => ({ id: s.name, name: s.name, description: s.description, enabled: s.enabled }));
    },
    toggle: async (id: string, on: boolean) => {
      const r = await this.call<{ ok: boolean; error?: string }>("POST", "/skills/toggle", { name: id, enabled: on });
      if (!r.ok) throw new AppError("VALIDATION", r.error ?? "Talon did not change the skill");
    },
    get: async (id: string) => {
      const home = this.cfg.talonHome;
      if (!home) throw new AppError("RUNTIME_UNSUPPORTED", "A skill's text is readable when Talon runs on this server");
      // Only a name Talon just listed, so the path can't leave its skills folder.
      const skill = (await this.skills.list()).find((s) => s.id === id);
      if (!skill) throw new AppError("NOT_FOUND", "No such skill");
      const dir = join(home, "workspace", "skills", skill.name);
      const raw = await readFile(join(dir, "SKILL.md"), "utf8").catch(() => "");
      const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => !["SKILL.md", ".disabled", ".talon-install.json"].includes(f)).sort();
      return { ...skill, body: raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim(), files };
    },
  };

  /** Memory (talon routes/memory.ts): read-only over the bridge by design; changes go through the agent itself. */
  memory = {
    list: async (q: { q?: string; kind?: string; limit?: number }) => {
      const p = new URLSearchParams({ limit: String(Math.min(q.limit ?? 100, 100)) });
      if (q.q) p.set("q", q.q);
      if (q.kind) p.set("kind", q.kind);
      const { rows } = await this.call<{ rows: MemoryRowWire[] }>("GET", `/memory?${p}`);
      return rows.map(memoryItem);
    },
    why: async (id: string) => {
      const r = await this.call<{ row: MemoryRowWire; history: { op: string; at: number; reason?: string }[] }>("GET", `/memory/why?id=${encodeURIComponent(id)}`);
      return { item: memoryItem(r.row), history: r.history.map((h) => ({ op: h.op, at: iso(h.at) ?? "", reason: h.reason })) };
    },
  };

  /** The heartbeat (GET/POST /config): on/off and minutes. Talon ignores an out-of-range value, so its reply is the truth. */
  heartbeat = {
    get: async () => heartbeatOf(await this.call<ConfigWire>("GET", "/config")),
    set: async (c: { enabled?: boolean; intervalMinutes?: number }) => {
      const body: Record<string, unknown> = {};
      if (c.enabled !== undefined) body.heartbeat = c.enabled;
      if (c.intervalMinutes !== undefined) body.heartbeatIntervalMinutes = c.intervalMinutes;
      return heartbeatOf(await this.call<ConfigWire>("POST", "/config", body));
    },
  };

  /** Talon's log (GET /logs, operator) and the runs it records; a run's transcript is a file on Talon's host. */
  activity = {
    list: async (q: { limit?: number }) => {
      const { entries } = await this.call<{ entries: LogEntryWire[] }>("GET", `/logs?lines=${Math.min(q.limit ?? 1000, 1000)}`);
      // An id that stays the same as the window moves (the time, then its place among lines of the same millisecond),
      // so an open row stays open across refreshes.
      const seen = new Map<number, number>();
      return entries.map((e): ActivityEntry => {
        const n = seen.get(e.ts) ?? 0;
        seen.set(e.ts, n + 1);
        return { id: `${e.ts}-${n}`, at: iso(e.ts) ?? "", level: LEVEL[e.level] ?? "info", source: e.component, text: e.msg || e.err || "", detail: e.stack ?? (e.msg && e.err ? e.err : undefined) };
      });
    },
    runs: pairRuns,
    transcript: async (ref: string) => {
      const home = this.cfg.talonHome;
      if (!home) throw new AppError("RUNTIME_UNSUPPORTED", "Run transcripts are readable when Talon runs on this server");
      // A file name inside one of the three run folders, nothing else.
      if (!/^(heartbeats|jobs|dreams)\/[\w.-]+\.md$/.test(ref)) throw new AppError("VALIDATION", "Not a run transcript");
      return readFile(join(home, "workspace", "logs", ...ref.split("/")), "utf8").catch(() => { throw new AppError("NOT_FOUND", "That transcript is gone"); });
    },
  };

  /** Talon's inbound path (triggers.inbound wake.chat_message): one fixed line to a dedicated chat. */
  private wakeChat: string | null = null;
  async wake(text: string) {
    if (!this.wakeChat) {
      const found = (await this.listSessions({ search: "Dayline events" })).items.find((s) => s.title === "Dayline events");
      this.wakeChat = found?.id ?? (await this.createSession({ title: "Dayline events" })).id;
    }
    await this.call("POST", "/send", { chatId: this.wakeChat, text });
    return { session: this.wakeChat };
  }

  // ------------------------------------------------------------------ event stream

  private emit(e: RuntimeEvent) { for (const l of this.listeners) { try { l(e); } catch { /* ignore */ } } }

  private startStream() {
    if (this.abort) return;
    let first = true;
    const loop = async () => {
      while (!this.stopped) {
        this.abort = new AbortController();
        try {
          await this.rediscover();
          if (!first) await this.authenticate(); // each reconnect: the credential may have been rotated or revoked (connect() just checked it)
          first = false;
          const res = await this.f(this.cfg.baseUrl + "/events", { headers: { ...this.headers(), accept: "text/event-stream" }, signal: this.abort.signal });
          if (!res.ok || !res.body) throw new Error(`events HTTP ${res.status}`);
          this.backoff = 1000;
          this.emit({ t: "connection", state: "up" });
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += value;
            let i;
            while ((i = buf.indexOf("\n\n")) !== -1) {
              const frame = buf.slice(0, i); buf = buf.slice(i + 2);
              const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
              if (data) { try { this.onBridgeEvent(JSON.parse(data)); } catch (e) { log.debug("talon frame parse failed", { err: String(e) }); } }
            }
          }
        } catch (e) {
          if (this.stopped) return;
          log.warn("talon event stream dropped", { err: String(e) });
          if (this.refused) { this.abort = null; this.emit({ t: "connection", state: "down", reason: "credentials refused" }); return; } // retrying would lock this address out
        }
        this.abort = null;
        this.emit({ t: "connection", state: "down", reason: "event stream closed" });
        await new Promise((r) => setTimeout(r, this.backoff + Math.random() * 500));
        this.backoff = Math.min(this.backoff * 2, 30_000);
      }
    };
    void loop();
  }

  private onBridgeEvent(ev: { kind: string; chatId?: string; [k: string]: unknown }) {
    const s = ev.chatId ?? "";
    switch (ev.kind) {
      case "hello": this.failedTurns.clear(); this.emit({ t: "replay.gap", session: "*" }); break; // reconnect: reconcile open chats
      case "turn_start": this.failedTurns.delete(s); this.emit({ t: "turn.started", session: s, turn: null }); break;
      case "delta": this.emit({ t: "turn.delta", session: s, turn: null, text: String(ev.text ?? "") }); break;
      case "reasoning": this.emit({ t: "turn.reasoning", session: s, turn: null, text: String(ev.text ?? "") }); break;
      case "tool": this.emit({ t: "turn.tool", session: s, turn: null, phase: ev.error ? "error" : ev.phase === "result" ? "end" : "start", toolId: String(ev.id), name: String(ev.name), input: ev.input, output: ev.output ?? ev.error }); break;
      // Talon sends `error` (the model's message: a wrong key, model id or endpoint) and then `turn_end` for the same
      // turn; the error ends it, so the turn_end after it is dropped rather than reported as ok.
      case "turn_end": if (!this.failedTurns.delete(s)) this.emit({ t: "turn.ended", session: s, turn: null, status: "ok", usage: ev.usage as Record<string, number> | undefined }); break;
      case "error": if (this.failedTurns.has(s)) break; this.failedTurns.add(s); this.emit({ t: "turn.ended", session: s, turn: null, status: "error", error: typeof ev.message === "string" && ev.message ? ev.message : undefined }); break;
      case "message": {
        const m = ev.message as ClientMessage | undefined;
        if (m) this.emit({ t: "message", session: m.chatId, messageId: String(m.id), role: m.role, text: stripContext(m.text), proactive: false });
        break;
      }
      case "chat_created": case "chat_updated": {
        const c = ev.chat as ClientChat | undefined;
        if (c) this.emit({ t: "session.changed", session: c.id, title: c.title ?? undefined });
        break;
      }
      case "chat_deleted": this.emit({ t: "session.changed", session: String(ev.chatId ?? (ev as { id?: string }).id ?? "") }); break;
      case "bye": this.emit({ t: "connection", state: "down", reason: String(ev.reason ?? "bye") }); break;
    }
  }

  private toMessage(m: ClientMessage): RuntimeMessage {
    return {
      id: String(m.id), sessionId: m.chatId, role: m.role, text: m.role === "user" ? stripContext(m.text) : m.text, createdAt: new Date(m.ts).toISOString(),
      tools: m.tools?.map((t) => ({ toolId: t.id, name: t.name, input: t.input, output: t.output, error: t.error })),
      attachments: m.attachments?.map((a) => ({ ref: a.url ?? a.path, name: a.name, mime: a.mimeType, size: a.size })),
    };
  }
}
