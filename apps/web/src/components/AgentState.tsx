import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { CircleCheck, CircleDashed, TriangleAlert } from "lucide-react";
import type { Task } from "@dayline/contracts";
import { cn, toast } from "@dayline/ui";
import { api } from "../lib/api";
import { newKey } from "../lib/key";
import { useSession } from "../lib/session";
import { tookText, useAgentRun } from "../lib/agent-run";

/** A turning ring: the agent is working. The same glyph on a record and on Chat in the rail. */
export const WorkingRing = ({ size = 13, className }: { size?: number; className?: string }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden className={cn("dl-working shrink-0", className)}>
    <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.25" />
    <path d="M8 1.75a6.25 6.25 0 0 1 6.25 6.25" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/** Is the agent unreachable? "Not connected" counts: nothing starts until it is. */
export function useAgentOffline(): boolean {
  const { ws } = useSession();
  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id) });
  return !!rt.data && (!rt.data.configured || rt.data.health?.state === "down");
}

/** Glyph, words and at most one thing to press, in the row's own type: no fill, no edge (design rule 1). */
function Line({ glyph, children, action, className }: { glyph: ReactNode; children: ReactNode; action?: { label: string; onClick: () => void; href?: string; disabled?: boolean }; className?: string }) {
  const press = "font-semibold text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-current disabled:opacity-60";
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-ink-muted", className)} data-widget="agent-state">
      {glyph}<span>{children}</span>
      {action && <><span aria-hidden>·</span>{action.href
        ? <a href={action.href} className={press} onClick={(e) => { e.preventDefault(); e.stopPropagation(); action.onClick(); }}>{action.label}</a>
        : <button type="button" className={press} disabled={action.disabled} onClick={(e) => { e.stopPropagation(); action.onClick(); }}>{action.label}</button>}</>}
    </span>
  );
}

const WARN = <TriangleAlert size={13} aria-hidden className="shrink-0 text-warn" />;
const WAIT = <CircleDashed size={13} aria-hidden className="shrink-0 text-ink-faint" />;

/** Where a task that is the agent's stands (ADR-060): waiting, working, done, or stuck with one way on. */
export function AgentTaskState({ task }: { task: Task }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const router = useRouter();
  const offline = useAgentOffline();
  const start = useMutation({
    mutationFn: () => api.op(ws.id, "tasks_start_agent", { task_id: task.id, idempotency_key: newKey() }),
    onError: (e: Error) => toast.error(`Couldn't start your agent: ${e.message}`),
    onSettled: () => qc.invalidateQueries({ queryKey: ["tasks", ws.id] }),
  });
  const s = task.agent;
  if (!s) return <Line glyph={WAIT}>With your agent</Line>;
  const again = (label: string) => ({ label, onClick: () => start.mutate(), disabled: start.isPending });
  const card = s.cardId ? `/inbox?view=all&card=${s.cardId}` : null;
  if (s.state === "done") return (
    <Line glyph={<CircleCheck size={13} aria-hidden className="shrink-0 text-ok" />} action={card ? { label: "Open result", href: card, onClick: () => router.history.push(card) } : undefined}>
      Done by your agent{s.seconds !== null ? ` in ${tookText(s.seconds)}` : ""}
    </Line>
  );
  if (offline) return <Line glyph={WARN}>Your agent is offline. {s.state === "waiting" ? "It starts when it's back." : ""}</Line>;
  if (s.state === "working") return <Line glyph={<WorkingRing className="text-info" />}>Your agent is working on it</Line>;
  if (s.state === "waiting") return <Line glyph={WAIT}>With your agent · starting</Line>;
  if (s.state === "stopped") return <Line glyph={WARN} action={again("Try again")}>Your agent stopped before finishing</Line>;
  if (s.state === "paused") return <Line glyph={WAIT} action={again("Continue")}>Your agent paused</Line>;
  return <Line glyph={WAIT} action={again("Start")}>With your agent</Line>;
}

const NOUN: Record<string, [string, string]> = { "tasks:task": ["task", "tasks"], "notes:note": ["note", "notes"], "inbox:card": ["card", "cards"], "projects:project": ["project", "projects"], "crm:person": ["person", "people"], "crm:company": ["company", "companies"], "crm:deal": ["deal", "deals"] };

/** Under a note's, deal's, project's or invoice's title: the agent is on it now, or what its last run added. Else nothing. */
export function AgentRunLine({ refStr, from }: { refStr: string; from: string }) {
  const run = useAgentRun(refStr);
  if (run?.working.includes(refStr)) return <Line glyph={<WorkingRing className="text-info" />}>Your agent is working on this</Line>;
  if (!run?.last?.made.length) return null;
  const by = new Map<string, number>();
  for (const m of run.last.made) { const t = m.ref.split(":").slice(0, 2).join(":"); by.set(t, (by.get(t) ?? 0) + 1); }
  const said = [...by].flatMap(([t, n]) => (NOUN[t] ? [`${n} ${NOUN[t]![n === 1 ? 0 : 1]}`] : []));
  if (!said.length) return null;
  return <Line glyph={<CircleCheck size={13} aria-hidden className="shrink-0 text-ok" />}>Your agent added {said.join(" and ")} from this {from}</Line>;
}
