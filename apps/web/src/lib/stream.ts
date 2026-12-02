import type { AgentRunState, Card, FinishedTask } from "@dayline/contracts";

/** Live updates (spec §4). EventSource resumes with Last-Event-ID automatically. */
export type ChatEvent = { type: string; data: { sessionId: string; text?: string; name?: string; phase?: string; toolId?: string; input?: unknown; output?: unknown; status?: string; error?: string; role?: string; messageId?: string; title?: string } };
export function openStream(handlers: { card: (c: Card) => void; reset: () => void; status: (ok: boolean) => void; chat?: (e: ChatEvent) => void; runtime?: (d: { state: string; lastError?: string }) => void; entity?: (d: { module: string; ref: string; verb: string }) => void; modules?: () => void; agentRun?: (d: { state: AgentRunState; refs: string[]; finished: FinishedTask[] }) => void }): () => void {
  const es = new EventSource("/api/stream", { withCredentials: true });
  es.addEventListener("open", () => handlers.status(true));
  es.addEventListener("hello", () => handlers.status(true));
  es.addEventListener("error", () => handlers.status(false));
  es.addEventListener("card.upserted", (e) => handlers.card(JSON.parse((e as MessageEvent).data).data as Card));
  es.addEventListener("stream.reset", () => handlers.reset());
  for (const t of ["turn.started", "turn.delta", "turn.reasoning", "turn.tool", "turn.ended", "chat.message", "session.updated"])
    es.addEventListener(t, (e) => handlers.chat?.(JSON.parse((e as MessageEvent).data) as ChatEvent));
  es.addEventListener("runtime.status", (e) => handlers.runtime?.(JSON.parse((e as MessageEvent).data).data));
  es.addEventListener("entity.changed", (e) => handlers.entity?.(JSON.parse((e as MessageEvent).data).data));
  es.addEventListener("agent.run", (e) => handlers.agentRun?.(JSON.parse((e as MessageEvent).data).data));
  es.addEventListener("modules.changed", () => handlers.modules?.());
  return () => es.close();
}
