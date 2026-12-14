import { useSyncExternalStore } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { AgentRunState, Card, FinishedTask } from "@dayline/contracts";
import { toast } from "@dayline/ui";
import { api } from "./api";
import { useSession } from "./session";
import { useAnyTurnLive } from "./chat-live";

/**
 * What the agent is doing for the person (ADR-060): the record a run covers says so, the Chat item in the rail shows a
 * ring while any turn is live, and a finished handover says it once.
 */

/** Is the agent working on this record now, and what did its last run on it add? */
export function useAgentRun(ref: string) {
  const { ws } = useSession();
  return useQuery({ queryKey: ["agent-run", ws.id, ref], queryFn: () => api.agentRun(ws.id, ref) }).data;
}

/** Any agent turn is live: a run Dayline started, or a chat, a check-in or a schedule the stream reports. */
export function useAgentBusy(ws: string | undefined): boolean {
  const run = useQuery({ queryKey: ["agent-run", ws, ""], queryFn: () => api.agentRun(ws!), enabled: !!ws });
  const turn = useAnyTurnLive();
  return turn || (run.data?.working.length ?? 0) > 0;
}

/** A length of time the way a person says it: "44 s", "3 min", "2 h". */
export function tookText(seconds: number): string {
  if (seconds < 90) return `${seconds} s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} days`;
}

// A finished handover is said once, whichever comes first: its report, or the end of the run. The server decides both
// (core/handover.ts). A task opened and done again is a new finish.
const said = new Set<string>();
function sayFinished(t: FinishedTask, go: (href: string) => void) {
  const finish = `${t.ref}@${t.at}`;
  if (said.has(finish)) return;
  said.add(finish);
  const id = t.ref.split(":")[2]!;
  // In a hidden tab the push says it (sw.js shows it when no Dayline window is visible).
  toast("Your agent finished", { id: `agent-done-${id}`, description: t.title, duration: 15_000, action: { label: "Open", onClick: () => go(t.cardId ? `/inbox?view=ready&card=${t.cardId}` : `/tasks?task=${id}`) } });
}

/** A run started, ended, or waits for the agent to come back. */
export function onAgentRun(ws: string, qc: QueryClient, e: { state: AgentRunState; refs: string[]; finished: FinishedTask[] }, go: (href: string) => void) {
  qc.invalidateQueries({ queryKey: ["agent-run", ws] });
  for (const m of new Set(["tasks", ...e.refs.map((r) => r.split(":")[0]!)])) qc.invalidateQueries({ queryKey: [m, ws] });
  for (const t of e.finished) sayFinished(t, go);
}

// ---- "N new" on Ready: reports and briefings written since this device last showed that list.
const seenKey = (ws: string) => `dayline.readySeen:${ws}`;
const subs = new Set<() => void>();
const memory = new Map<string, number>(); // where storage is blocked, for this visit
function readSeen(ws: string): number | null {
  try { const v = localStorage.getItem(seenKey(ws)); if (v) return Number(v); } catch { /* blocked */ }
  return memory.get(ws) ?? null;
}
export function markReadySeen(ws: string, cards: Card[]) {
  const newest = Math.max(readSeen(ws) ?? 0, ...cards.map((c) => Date.parse(c.writtenAt ?? c.createdAt)));
  if (newest === readSeen(ws)) return;
  memory.set(ws, newest);
  try { localStorage.setItem(seenKey(ws), String(newest)); } catch { /* blocked */ }
  for (const s of subs) s();
}

/** Today and the new-results badge use the same snapshot. The first visit starts from what is there. */
export function useReadyInbox() {
  const { ws } = useSession();
  const ready = useQuery({ queryKey: ["inbox", ws.id, "ready"], queryFn: async () => {
    const r = await api.inbox(ws.id, "ready");
    if (readSeen(ws.id) === null) markReadySeen(ws.id, r.cards);
    return r;
  } });
  const seen = useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb); }, () => readSeen(ws.id));
  const fresh = seen === null ? 0 : (ready.data?.cards ?? []).filter((c) => (c.kind === "report" || c.kind === "briefing") && c.state === "open" && Date.parse(c.writtenAt ?? c.createdAt) > seen).length;
  return { ready, fresh };
}
