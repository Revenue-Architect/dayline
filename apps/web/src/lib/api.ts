import type { ActivityEntry, AgentProfile, AgentRun, AgentRunInfo, HeartbeatConfig, MemoryItem, MemoryTrail, SkillDetail, SkillInfo, CalendarAccount, Card, CardHumanAction, CapabilityDescriptor, ConnectionInfo, IntegrationToolkit, IntegrationsStatus, MessageHit, ModelChoice, ModuleInfo, OAuthClientInfo, OpMap, OpName, RuntimeCommand, WorkingHours } from "@dayline/contracts";
import { newKey } from "./key";

let csrf = "";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: Record<string, unknown>) { super(message); }
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (init.method && init.method !== "GET" && csrf) headers.set("x-csrf", csrf);
  const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new ApiError(res.status, j?.error?.code ?? j?.code ?? "HTTP_" + res.status, j?.error?.message ?? j?.message ?? res.statusText, j?.error?.details);
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

const opRequest = (ws: string, name: string, input: unknown) => req<unknown>(`/api/w/${ws}/ops/${encodeURIComponent(name)}`, { method: "POST", body: JSON.stringify(input) });

/** The input may be left out only when the operation's input has no required field (it is sent as `{}`). */
type OpArgs<K extends OpName> = {} extends OpMap[K]["input"] ? [input?: OpMap[K]["input"]] : [input: OpMap[K]["input"]];

function op<K extends OpName>(ws: string, name: K, ...args: OpArgs<K>): Promise<OpMap[K]["output"]>;
function op(ws: string, name: string, input: unknown = {}): Promise<unknown> {
  return opRequest(ws, name, input);
}

export interface Me { user: { id: string; email: string; name: string; timezone: string | null }; workspaces: { id: string; name: string; timezone: string; role: string; workingHours?: WorkingHours | null }[]; csrf: string }

export interface ChatSession { id: string; title: string | null; lastActivityAt: string | null; preview?: string | null }
export interface ChatMessage { id: string; role: "user" | "assistant" | "system" | "tool"; text: string; createdAt: string; tools?: ChatTool[]; attachments?: { ref: string; name: string; mime: string; size?: number }[] }
/** An agent token as the owner sees it (never the token itself). */
export interface AgentToken { id: string; actorType: "runtime" | "external_client"; label: string; scopes: string[]; grants: string[] | null; createdAt: string; lastUsedAt: string | null }
/** A file uploaded to the runtime, waiting to go with the next message. */
export interface Attachment { ref: string; name: string; mime: string; size: number }
export interface ChatTool { toolId: string; name: string; input?: unknown; output?: unknown; error?: string }
export interface RuntimeHealth { state: string; latencyMs: number | null; version: string | null; lastError?: string }
/** The Agent screen's overview (GET …/agent/status): each part is absent when the runtime couldn't say. */
export interface AgentStatus {
  profile: AgentProfile; health: RuntimeHealth | null; heartbeat: HeartbeatConfig | null;
  nextWake: { at: string | null; reason: "due" | "backoff" | "running" | "unknown" | "off" } | null;
  running: AgentRun[]; lastRun: AgentRun | null; lastError: { at: string; text: string; source: string | null } | null; logRead: boolean;
}
export interface RuntimeInfo { configured: boolean; type?: string; health?: RuntimeHealth; capabilities?: CapabilityDescriptor[]; connection?: ConnectionInfo | null; canConnectLocal?: boolean }
/** How to reach the agent (connection wizard, spec §8.1): the Talon on this server, a pairing link, or its details by hand. */
export type ConnectRequest = { mode: "local" } | { mode: "pair"; link: string } | { mode: "manual"; url: string; token: string; fingerprint?: string };
export interface SystemHealth { version: string; migrations: { latest: string | null; count: number }; runtime: { type: string; label: string; status: string; compatibility: string; detected_version: string | null; bridge_protocol: number | null; last_error: string | null; health: RuntimeHealth | null } | null }
export interface IntegrationsInfo { client: OAuthClientInfo; accounts: CalendarAccount[] }
export interface ProviderCalendar { id: string; summary: string; primary: boolean }
/** Does the connected runtime declare this operation? Controls follow declared operations, never the runtime's name (FR-RT-3). */
export const can = (rt: RuntimeInfo | undefined, id: string, op: string) => !!rt?.capabilities?.some((c) => c.id === id && c.ops.includes(op));

export const api = {
  runtime: (ws: string) => req<RuntimeInfo>(`/api/w/${ws}/runtime`),
  connectRuntime: (ws: string, body: ConnectRequest) => req<RuntimeInfo>(`/api/w/${ws}/runtime/connect`, { method: "POST", body: JSON.stringify(body) }),
  testRuntime: (ws: string) => req<{ health: RuntimeHealth }>(`/api/w/${ws}/runtime/test`, { method: "POST", body: "{}" }),
  agentProfile: (ws: string) => req<{ profile: AgentProfile }>(`/api/w/${ws}/agent/profile`),
  /** What the agent is working on now, and what its last run for `ref` added (ADR-060). */
  agentRun: (ws: string, ref?: string) => req<AgentRunInfo>(`/api/w/${ws}/agent/run${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`),
  agentStatus: (ws: string) => req<AgentStatus>(`/api/w/${ws}/agent/status`),
  agentSkills: (ws: string) => req<{ skills: SkillInfo[] }>(`/api/w/${ws}/agent/skills`),
  agentSkill: (ws: string, id: string) => req<{ skill: SkillDetail }>(`/api/w/${ws}/agent/skills/${encodeURIComponent(id)}`),
  toggleSkill: (ws: string, id: string, enabled: boolean) => req<{ ok: true }>(`/api/w/${ws}/agent/skills/${encodeURIComponent(id)}/toggle`, { method: "POST", body: JSON.stringify({ enabled }) }),
  agentMemory: (ws: string, q: { q?: string; kind?: string }) => req<{ items: MemoryItem[] }>(`/api/w/${ws}/agent/memory?${new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][])}`),
  agentMemoryWhy: (ws: string, id: string) => req<MemoryTrail>(`/api/w/${ws}/agent/memory/${encodeURIComponent(id)}`),
  setHeartbeat: (ws: string, body: { enabled?: boolean; intervalMinutes?: number }) => req<{ heartbeat: HeartbeatConfig }>(`/api/w/${ws}/agent/heartbeat`, { method: "PATCH", body: JSON.stringify(body) }),
  agentActivity: (ws: string) => req<{ runs: AgentRun[]; entries: ActivityEntry[] }>(`/api/w/${ws}/agent/activity`),
  runTranscript: (ws: string, ref: string) => req<{ text: string }>(`/api/w/${ws}/agent/activity/transcript?ref=${encodeURIComponent(ref)}`),
  systemHealth: (ws: string) => req<SystemHealth>(`/api/w/${ws}/health`),
  sessions: (ws: string) => req<{ items: ChatSession[] }>(`/api/w/${ws}/chat/sessions`),
  createSession: (ws: string, title?: string) => req<{ session: ChatSession }>(`/api/w/${ws}/chat/sessions`, { method: "POST", body: JSON.stringify({ title }) }),
  renameSession: (ws: string, id: string, title: string) => req<{ ok: true }>(`/api/w/${ws}/chat/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ title }) }),
  deleteSession: (ws: string, id: string) => req<{ ok: true }>(`/api/w/${ws}/chat/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  history: (ws: string, id: string) => req<{ items: ChatMessage[] }>(`/api/w/${ws}/chat/sessions/${id}/history?limit=200`),
  send: (ws: string, id: string, text: string, context?: unknown, attachments?: Attachment[]) => req(`/api/w/${ws}/chat/sessions/${id}/turns`, { method: "POST", body: JSON.stringify({ text, context, attachments: attachments?.length ? attachments.map(({ ref, name, mime }) => ({ ref, name, mime })) : undefined, idempotency_key: newKey() }) }),
  upload: (ws: string, file: File) => req<Attachment>(`/api/w/${ws}/chat/uploads`, { method: "POST", body: file, headers: { "content-type": file.type || "application/octet-stream", "x-filename": encodeURIComponent(file.name) } }),
  mediaUrl: (ws: string, ref: string) => `/api/w/${ws}/chat/media?ref=${encodeURIComponent(ref)}`,
  model: (ws: string, id: string) => req<{ models: { active: string; models: ModelChoice[] } | null; effort: { active: string; levels: string[] } | null }>(`/api/w/${ws}/chat/sessions/${id}/model`),
  setModel: (ws: string, id: string, patch: { model?: string; effort?: string }) => req(`/api/w/${ws}/chat/sessions/${id}/model`, { method: "POST", body: JSON.stringify(patch) }),
  commands: (ws: string) => req<{ commands: RuntimeCommand[] }>(`/api/w/${ws}/chat/commands`),
  tokens: (ws: string) => req<{ tokens: AgentToken[] }>(`/api/w/${ws}/mcp-tokens`),
  createToken: (ws: string, body: { label: string; actor_type: "runtime" | "external_client"; scopes?: string[] }) => req<{ token: string; token_id: string; mcp_url: string }>(`/api/w/${ws}/mcp-tokens`, { method: "POST", body: JSON.stringify(body) }),
  revokeToken: (ws: string, id: string) => req(`/api/w/${ws}/mcp-tokens/${encodeURIComponent(id)}`, { method: "DELETE" }),
  pushKey: (ws: string) => req<{ publicKey: string }>(`/api/w/${ws}/push/key`),
  pushSubscribe: (ws: string, sub: { endpoint: string; keys: { p256dh: string; auth: string } }) => req(`/api/w/${ws}/push/subscriptions`, { method: "POST", body: JSON.stringify(sub) }),
  pushUnsubscribe: (ws: string, endpoint: string) => req(`/api/w/${ws}/push/subscriptions`, { method: "DELETE", body: JSON.stringify({ endpoint }) }),
  pushTest: (ws: string) => req<{ sent: number; failed: number }>(`/api/w/${ws}/push/test`, { method: "POST", body: "{}" }),
  searchChats: (ws: string, q: string) => req<{ results: MessageHit[] }>(`/api/w/${ws}/chat/search?q=${encodeURIComponent(q)}`),
  interrupt: (ws: string, id: string) => req(`/api/w/${ws}/chat/sessions/${id}/interrupt`, { method: "POST", body: "{}" }),
  queue: (ws: string, id: string, text: string) => req<{ ok: true }>(`/api/w/${ws}/chat/sessions/${encodeURIComponent(id)}/queue`, { method: "POST", body: JSON.stringify({ text }) }),
  async me(): Promise<Me> { const m = await req<Me>("/api/me"); csrf = m.csrf; return m; },
  signIn: (email: string, password: string) => req("/api/auth/sign-in/email", { method: "POST", body: JSON.stringify({ email, password }) }),
  setup: () => req<{ needed: boolean; url: string; origins: string[] }>("/api/setup"),
  // Signs out every other session; this one stays.
  changePassword: (currentPassword: string, newPassword: string) => req("/api/auth/change-password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword, revokeOtherSessions: true }) }),
  // First run: the owner's account, with the setup code the server logged (Better Auth signs them in).
  createOwner: (email: string, password: string, code: string) => req("/api/auth/sign-up/email", { method: "POST", body: JSON.stringify({ email, password, name: email.split("@")[0], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }), headers: { "x-dayline-setup-code": code } }),
  signOut: () => req("/api/auth/sign-out", { method: "POST", body: "{}" }),
  health: () => req<{ ok: boolean; version: string }>("/healthz"),
  modules: (ws: string) => req<{ modules: ModuleInfo[] }>(`/api/w/${ws}/modules`),
  setModule: (ws: string, id: string, patch: { enabled?: boolean; wake?: boolean }) => req<{ modules: ModuleInfo[] }>(`/api/w/${ws}/modules/${id}`, { method: "PUT", body: JSON.stringify(patch) }),
  integrations: (ws: string) => req<IntegrationsInfo>(`/api/w/${ws}/integrations`),
  saveGoogleClient: (ws: string, body: { client_id: string; client_secret: string }) => req<IntegrationsInfo>(`/api/w/${ws}/integrations/google/client`, { method: "PUT", body: JSON.stringify(body) }),
  startGoogleOAuth: (ws: string) => req<{ redirectUrl: string }>(`/api/w/${ws}/integrations/google/start`, { method: "POST", body: "{}" }),
  accountCalendars: (ws: string, accountId: string) => req<{ calendars: ProviderCalendar[] }>(`/api/w/${ws}/integrations/${encodeURIComponent(accountId)}/calendars`),
  setAccountCalendars: (ws: string, accountId: string, calendars: string[]) => req<{ account: CalendarAccount }>(`/api/w/${ws}/integrations/${encodeURIComponent(accountId)}/calendars`, { method: "PUT", body: JSON.stringify({ calendars }) }),
  disconnectIntegration: (ws: string, accountId: string) => req<{ ok: true }>(`/api/w/${ws}/integrations/${encodeURIComponent(accountId)}`, { method: "DELETE" }),
  /** Integrations through Composio (ADR-063): the API key, apps to connect, connected accounts. */
  composio: (ws: string) => req<IntegrationsStatus>(`/api/w/${ws}/composio`),
  saveComposioKey: (ws: string, apiKey: string) => req<IntegrationsStatus>(`/api/w/${ws}/composio/key`, { method: "PUT", body: JSON.stringify({ api_key: apiKey }) }),
  removeComposioKey: (ws: string) => req<IntegrationsStatus>(`/api/w/${ws}/composio/key`, { method: "DELETE" }),
  composioToolkits: (ws: string, q: string) => req<{ toolkits: IntegrationToolkit[] }>(`/api/w/${ws}/composio/toolkits?${new URLSearchParams({ q })}`),
  connectComposio: (ws: string, toolkit: string) => req<{ redirectUrl: string }>(`/api/w/${ws}/composio/connect`, { method: "POST", body: JSON.stringify({ toolkit }) }),
  disconnectComposio: (ws: string, id: string) => req<{ ok: true }>(`/api/w/${ws}/composio/accounts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** The operations a person can run and whether each only reads: what generated UI may Query or Mutate. */
  ops: (ws: string) => req<{ operations: { name: string; module: string; effect: "read" | "write" }[] }>(`/api/w/${ws}/ops`),
  /** MCP Apps host (ADR-042): servers the person added, their widget tools, tool calls and one-time frames. */
  mcpApps: (ws: string) => req<{ servers: McpAppServer[] }>(`/api/w/${ws}/mcp-apps`),
  addMcpApp: (ws: string, body: { label: string; url: string; token?: string }) => req<{ server: McpAppServer }>(`/api/w/${ws}/mcp-apps`, { method: "POST", body: JSON.stringify(body) }),
  removeMcpApp: (ws: string, id: string) => req<{ ok: true }>(`/api/w/${ws}/mcp-apps/${encodeURIComponent(id)}`, { method: "DELETE" }),
  mcpAppTools: (ws: string, id: string) => req<{ tools: { name: string; description: string | null; resourceUri: string }[] }>(`/api/w/${ws}/mcp-apps/${encodeURIComponent(id)}/tools`),
  mcpAppCall: (ws: string, id: string, name: string, args: Record<string, unknown>) => req<unknown>(`/api/w/${ws}/mcp-apps/${encodeURIComponent(id)}/call`, { method: "POST", body: JSON.stringify({ name, arguments: args }) }),
  mcpAppFrame: (ws: string, id: string, uri: string) => req<{ src: string }>(`/api/w/${ws}/mcp-apps/${encodeURIComponent(id)}/frame`, { method: "POST", body: JSON.stringify({ uri }) }),
  /** Any module operation, through the one server path (ADR-027): its input and result are typed by name (C1). */
  op,
  /** Generated UI only: an operation named at run time, so neither its input nor its result is known here. */
  opByName: (ws: string, name: string, input: unknown): Promise<unknown> => opRequest(ws, name, input),
  inbox: (ws: string, view: "needs_me" | "ready" | "archive" | "all", opts?: { kind?: string; cursor?: string }) => {
    const p = new URLSearchParams({ view });
    if (opts?.kind) p.set("kind", opts.kind);
    if (opts?.cursor) p.set("cursor", opts.cursor);
    return req<{ cards: Card[]; nextCursor: string | null }>(`/api/w/${ws}/inbox?${p}`);
  },
  card: (ws: string, id: string) => req<{ card: Card }>(`/api/w/${ws}/inbox/${id}`),
  /** A person's action on a card and a draft's edit: operations, never run from generated UI (ADR-027, ADR-031). */
  act: (ws: string, id: string, a: Omit<CardHumanAction, "idempotency_key">) => op(ws, "inbox_act", { ...a, card_id: id, idempotency_key: newKey() }),
  editDraft: (ws: string, id: string, fields: Record<string, string>, expected_version: number) =>
    op(ws, "inbox_edit_draft", { card_id: id, fields, expected_version, idempotency_key: newKey() }),
  /** Proactive work watches (ADR-065): reuse the generic operation endpoint. */
  watchHook: (ws: string, id: string) => req<{url:string;token:string;subject:string}>(`/api/w/${ws}/watches/${id}/hook`),
  watchSources: (ws: string, input: OpMap["watch_sources"]["input"] = {}) => op(ws, "watch_sources", input),
  watchList: (ws: string, input: OpMap["watch_list"]["input"] = {}) => op(ws, "watch_list", input),
  watchUpsert: (ws: string, input: OpMap["watch_upsert"]["input"]) => op(ws, "watch_upsert", input),
  watchSetState: (ws: string, input: OpMap["watch_set_state"]["input"]) => op(ws, "watch_set_state", input),
};

export interface McpAppServer { id: string; label: string; url: string; createdAt: string; hasToken: boolean }
