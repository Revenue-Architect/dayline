import { useSyncExternalStore } from "react";
import type { ChatEvent } from "./stream";

/** Live, not-yet-persisted turn state per session, fed by the SSE stream. */
export interface LiveTurn {
  streaming: boolean;
  text: string;
  reasoning: string;
  reasoningDone: boolean;
  tools: { id: string; name: string; done: boolean; error: boolean; input?: unknown; output?: unknown }[];
  /** The turn failed: the runtime's message (Talon keeps it out of history, so the live turn holds it until the next one). */
  failed?: string;
}
const state = new Map<string, LiveTurn>();
const turnCounts = new Map<string, number>();
/** Tool payloads seen live, by tool id: history may not keep the output (Talon's openai-agents backend). */
const toolPayloads = new Map<string, { input?: unknown; output?: unknown }>();
export const liveToolPayload = (toolId: string) => toolPayloads.get(toolId);
const subs = new Set<() => void>();
let version = 0;
const bump = () => { version++; for (const s of subs) s(); };

const emptyTurn = (): LiveTurn => ({ streaming: false, text: "", reasoning: "", reasoningDone: false, tools: [] });

export function onChatEvent(e: ChatEvent, refetch: (sessionId: string) => void) {
  const id = e.data.sessionId;
  const cur = state.get(id) ?? emptyTurn();
  switch (e.type) {
    case "turn.started":
      turnCounts.set(id, (turnCounts.get(id) ?? 0) + 1);
      state.set(id, { streaming: true, text: "", reasoning: "", reasoningDone: false, tools: [] });
      break;
    case "turn.reasoning":
      state.set(id, { ...cur, streaming: true, reasoning: cur.reasoning + (e.data.text ?? ""), reasoningDone: false });
      break;
    case "turn.delta":
      state.set(id, { ...cur, streaming: true, text: cur.text + (e.data.text ?? ""), reasoningDone: cur.reasoning.length > 0 ? true : cur.reasoningDone });
      break;
    case "turn.tool": {
      const tools = cur.tools.slice();
      const i = tools.findIndex((t) => t.id === e.data.toolId);
      const prev = i === -1 ? undefined : tools[i];
      const t = { id: e.data.toolId ?? String(tools.length), name: e.data.name ?? "tool", done: e.data.phase !== "start", error: e.data.phase === "error", input: e.data.input ?? prev?.input, output: e.data.output ?? prev?.output };
      if (i === -1) tools.push(t); else tools[i] = t;
      if (t.input !== undefined || t.output !== undefined) toolPayloads.set(t.id, { input: t.input, output: t.output });
      state.set(id, { ...cur, streaming: true, tools });
      break;
    }
    case "chat.message": refetch(id); break;
    case "turn.ended": {
      const endedAt = turnCounts.get(id) ?? 0;
      if (e.data.status === "error") { state.set(id, { ...cur, streaming: false, reasoningDone: true, failed: e.data.error || "no reason given." }); refetch(id); break; }
      state.set(id, { ...cur, streaming: false, reasoningDone: true });
      refetch(id);
      setTimeout(() => { if ((turnCounts.get(id) ?? 0) === endedAt && !state.get(id)?.streaming) { state.delete(id); bump(); } }, 400);
      break;
    }
    case "session.updated": refetch("*sessions"); break;
  }
  bump();
}

/** After the live stream reconnects: drop turns whose end may have been missed; history and new events restore the truth. */
export function resetLiveTurns() { state.clear(); bump(); }

export function useLiveTurn(sessionId: string | null): LiveTurn | null {
  useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb); }, () => version);
  return sessionId ? state.get(sessionId) ?? null : null;
}

/** Is any agent turn streaming, in any conversation? */
export function useAnyTurnLive(): boolean {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb); }, () => [...state.values()].some((t) => t.streaming));
}

export function useTurnCount(sessionId: string | null): number {
  useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb); }, () => version);
  return sessionId ? turnCounts.get(sessionId) ?? 0 : 0;
}
