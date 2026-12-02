/** Runtime adapter contract (spec §7). Types only. */
export type CapabilityId =
  | "chat.sessions" | "chat.history" | "chat.messaging" | "chat.streaming" | "chat.turn_control"
  | "approvals" | "files" | "models" | "automations.cron" | "goals" | "heartbeat"
  | "triggers.inbound" | "mcp.registration" | "skills" | "memory" | "profile" | "activity"
  | `extensions.${string}`;

export interface CapabilityDescriptor {
  id: CapabilityId;
  version: number;
  ops: string[];
  limits?: Record<string, number | string | boolean>;
  permissions?: string[];
  configSchema?: Record<string, unknown>;
  extensions?: Record<string, unknown>;
}

export type AdapterContext = Record<string, unknown>;

export interface Page<T> { items: T[]; nextCursor: string | null }

export interface RuntimeSession { id: string; title: string | null; lastActivityAt: string | null; preview?: string | null }

export interface RuntimeMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  createdAt: string;
  tools?: { toolId: string; name: string; input?: unknown; output?: unknown; error?: string }[];
  attachments?: { ref: string; name: string; mime: string; size?: number }[];
}

export interface TurnRequest {
  runtimeSessionId: string;
  text: string;
  /** context-bearing text sent to the model only (Hermes api_text); adapters without it prefix `text`. */
  context?: string;
  attachments?: { ref: string; name: string; mime: string }[];
  origin: "user" | "dayline_approval" | "capture";
  cardId?: string;
  submissionId: string;
}

export type RuntimeEvent =
  | { t: "turn.started"; session: string; turn: string | null; seq?: number }
  | { t: "turn.delta"; session: string; turn: string | null; text: string; seq?: number }
  | { t: "turn.reasoning"; session: string; turn: string | null; text: string; seq?: number }
  | { t: "turn.tool"; session: string; turn: string | null; phase: "start" | "end" | "error"; toolId: string; name: string; input?: unknown; output?: unknown; seq?: number }
  | { t: "turn.ended"; session: string; turn: string | null; status: "ok" | "error" | "interrupted" | "unknown"; error?: string; usage?: Record<string, number>; seq?: number }
  | { t: "message"; session: string; messageId: string; role: "assistant" | "user" | "system"; text: string; proactive: boolean }
  | { t: "approval.requested"; session: string; requestId: string; kind: string; summary: string; detail?: unknown; choices: string[]; adapterContext?: AdapterContext; expiresAt?: string }
  | { t: "approval.settled"; session: string; requestId: string; decision: string; by: "dayline" | "elsewhere" | "timeout" }
  | { t: "session.changed"; session: string; title?: string }
  | { t: "replay.gap"; session: string }
  | { t: "connection"; state: "up" | "down" | "degraded"; reason?: string };

/** A model the runtime offers for a session (capability `models`, op `list`). */
export interface ModelChoice { id: string; name: string; provider?: string; reasoning?: boolean }
/** One of the runtime's own slash commands (capability `chat.messaging`, op `commands.list`): sent as plain text, answered by the runtime. */
export interface RuntimeCommand { name: string; description: string; args?: string; admin?: boolean }
/** A message found by the runtime's own search (capability `chat.history`, op `search`). */
export interface MessageHit { sessionId: string; sessionTitle: string | null; messageId: string; role: string; text: string; createdAt: string }

export interface HealthReport { state: "up" | "down" | "degraded"; latencyMs: number | null; version: string | null; lastError?: string }

export interface RuntimeAdapter {
  readonly type: string;
  describe(): Promise<CapabilityDescriptor[]>;
  connect(): Promise<{ detectedVersion: string | null; persist?: Record<string, unknown> }>;
  health(): Promise<HealthReport>;
  close(): Promise<void>;
  listSessions(q: { cursor?: string; search?: string }): Promise<Page<RuntimeSession>>;
  getHistory(sessionId: string, q: { before?: string; limit?: number }): Promise<Page<RuntimeMessage>>;
  createSession(o: { title?: string }): Promise<RuntimeSession>;
  renameSession(id: string, title: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  sendTurn(t: TurnRequest): Promise<{ turnRef: string | null; accepted: boolean }>;
  interrupt(sessionId: string): Promise<void>;
  queue?(sessionId: string, text: string): Promise<void>;
  steer?(sessionId: string, text: string): Promise<void>;
  subscribe(h: (e: RuntimeEvent) => void): () => void;
  respondApproval?(requestId: string, choice: string, ctx: AdapterContext): Promise<void>;
  upload(data: Uint8Array, meta: { name: string; mime: string }): Promise<{ ref: string }>;
  fetchMedia(ref: string): Promise<Response>;
  /** Per-session model and reasoning effort (capability `models`: `list`, `switch.session`, `effort.session`). */
  models?: {
    list(sessionId: string): Promise<{ active: string; models: ModelChoice[] }>;
    set(sessionId: string, model: string): Promise<void>;
    effort(sessionId: string): Promise<{ active: string; levels: string[] }>;
    setEffort(sessionId: string, effort: string): Promise<void>;
  };
  /** The runtime's own slash commands, for the composer's / menu (tier 3 pass-through). */
  listCommands?(): Promise<RuntimeCommand[]>;
  /** Full-text search across the runtime's conversations. */
  searchMessages?(q: string): Promise<MessageHit[]>;
  mcp: { manualInstructions(endpoint: { url: string; token: string }): string; reload?(): Promise<void> };
  /**
   * One short, fixed turn that tells the agent to look at workspace_changes (architecture §D.8). Says which conversation
   * it used, so its turn events can be told apart; a runtime that can't say leaves it out.
   */
  wake?(text: string): Promise<{ session: string } | void>;
  /** FR-AG-1 (capability `profile`, op `get`): who the agent is and what it runs on. */
  profile?: { get(): Promise<AgentProfile> };
  /** Where the connection points and which credential it holds, for the Agent screen. Never the secret. */
  connectionInfo?(): ConnectionInfo;
  /** The Agent screen (docs/plans/2026-11-30-talon-skills-memory-activity-heartbeat.md). Each is declared in describe(). */
  skills?: { list(): Promise<SkillInfo[]>; toggle(id: string, on: boolean): Promise<void>; get?(id: string): Promise<SkillDetail> };
  memory?: { list(q: { q?: string; kind?: string; limit?: number }): Promise<MemoryItem[]>; why(id: string): Promise<MemoryTrail> };
  heartbeat?: { get(): Promise<HeartbeatConfig>; set(c: Partial<Pick<HeartbeatConfig, "enabled" | "intervalMinutes">>): Promise<HeartbeatConfig> };
  activity?: { list(q: { limit?: number }): Promise<ActivityEntry[]>; runs(entries: ActivityEntry[], o?: { since?: string }): AgentRun[]; transcript?(ref: string): Promise<string> };
}

export interface SkillInfo { id: string; name: string; description: string; enabled: boolean }
export interface SkillDetail extends SkillInfo { body: string; files: string[] }
export interface MemoryItem {
  id: string; text: string; kind?: string; subject?: string; key?: string; trust?: string;
  confidence?: number; pinned?: boolean; hits?: number; createdAt: string | null; lastSeenAt: string | null;
}
export interface MemoryTrail { item: MemoryItem; history: { op: string; at: string; reason?: string }[] }
/** The runtime's own wake-up schedule; `uptimeMs` comes along from the same read. */
export interface HeartbeatConfig { enabled: boolean; intervalMinutes: number; minIntervalMinutes: number; uptimeMs?: number }
/** One line of the runtime's own log. */
export interface ActivityEntry { id: string; at: string; level: "debug" | "info" | "warn" | "error"; source?: string; text: string; detail?: string }
/** A background run pieced together from log lines (best effort: log wording is not a versioned contract). */
export interface AgentRun {
  id: string; kind: "heartbeat" | "cron" | "dream"; label: string; startedAt: string; endedAt?: string;
  status: "running" | "ok" | "failed"; error?: string; transcript?: string;
}

/** A run Dayline started for a person's changes (ADR-060): live, over, or waiting because the agent can't be reached. */
export type AgentRunState = "working" | "ended" | "offline";
/** A task a person handed over that the agent finished in the run, and the card with the result. */
export interface FinishedTask { ref: string; title: string; /** When it was completed: a task done again is a new finish. */ at: string; cardId: string | null }
/** `GET /agent/run?ref=`: what is live now, and what the last run that covered `ref` linked to it. */
export interface AgentRunInfo { working: string[]; last: { endedAt: string; made: { ref: string; title: string }[] } | null }

export interface AgentProfile { type: string; name?: string; backend?: string; model?: string }
export interface ConnectionInfo { mode: "local" | "paired"; baseUrl: string; credential: "open" | "shared" | "device" | null; deviceId: string | null; fingerprint: string | null; refused: boolean }

export function hasOp(caps: CapabilityDescriptor[], id: CapabilityId, op: string): boolean {
  return caps.some((c) => c.id === id && c.ops.includes(op));
}

/** How every wake message starts (core/wake.ts); chat shows such a turn as a note, not as the person's message. */
export const WAKE_PREFIX = "Dayline: something changed in your workspace.";
