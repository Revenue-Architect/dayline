import type { Card } from "./inbox.js";
import type { AgentRunState, FinishedTask } from "./runtime.js";

/** Server → browser SSE events (spec §4). */
export type StreamEvent =
  | { type: "card.upserted"; workspaceId: string; data: Card }
  | { type: "card.removed"; workspaceId: string; data: { id: string } }
  | { type: "runtime.status"; workspaceId: string; data: { state: string; latencyMs: number | null; lastError?: string } }
  | { type: "turn.started"; workspaceId: string; data: { sessionId: string } }
  | { type: "turn.delta"; workspaceId: string; data: { sessionId: string; text: string } }
  | { type: "turn.reasoning"; workspaceId: string; data: { sessionId: string; text: string } }
  | { type: "turn.tool"; workspaceId: string; data: { sessionId: string; phase: "start" | "end" | "error"; toolId: string; name: string; input?: unknown; output?: unknown } }
  | { type: "turn.ended"; workspaceId: string; data: { sessionId: string; status: string; error?: string } }
  | { type: "chat.message"; workspaceId: string; data: { sessionId: string; messageId: string; role: string; text: string } }
  | { type: "session.updated"; workspaceId: string; data: { sessionId: string; title?: string } }
  | { type: "entity.changed"; workspaceId: string; data: { module: string; ref: string; verb: string } }
  | { type: "agent.run"; workspaceId: string; data: { state: AgentRunState; refs: string[]; finished: FinishedTask[] } }
  | { type: "modules.changed"; workspaceId: string; data: Record<string, never> }
  | { type: "stream.reset"; workspaceId: string; data: Record<string, never> }
  | { type: "heartbeat"; workspaceId: string; data: { at: string } };
