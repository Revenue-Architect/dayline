import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bot, ChevronDown } from "lucide-react";
import type { RecordActivity } from "@dayline/contracts";
import { cn, toast } from "@dayline/ui";
import { api } from "../lib/api";
import { askAgent } from "../lib/ask";
import { relative } from "../lib/time";
import { useSession } from "../lib/session";
import { hrefOf } from "../genui/href";

/**
 * Agent commands on records (FR-AI-1): a module declares a few `{label, instruction}` slots per record type;
 * one helper sends the instruction with the record to the agent and opens the Assistant. Anything outward
 * still comes back as an approval card (ADR-019).
 */
/** `when`: shown only when the record's facts fit (passed by the screen that has the record). */
interface AgentCommand { label: string; instruction: string; when?: (facts: Record<string, unknown>) => boolean }
const COMMANDS: Record<string, AgentCommand[]> = {
  "tasks:task": [{ label: "Break this down", instruction: "Break this task down into a few concrete subtasks (tasks_create with its parent_id), and tell me what you added." }],
  "notes:note": [{ label: "Extract follow-ups", instruction: "Read this note and turn each commitment or follow-up in it into a task linked to the note (kind \"source\"), skipping ones already tracked. Tell me what you added." }],
  "inbox:card": [{ label: "Ask why", instruction: "Why did you publish this card? Say briefly what led to it and what you suggest I do." }],
  "crm:deal": [{ label: "Suggest the next step", instruction: "Look at this deal and its timeline and suggest the next step. If it has none, ask me before adding one." }],
  "crm:person": [{ label: "Prep me for a conversation", instruction: "Prepare me for a conversation with this person: who they are, what is open with them, and what to raise." }],
  "crm:company": [{ label: "Summarize this company", instruction: "Summarize where we stand with this company: open deals, recent activity and anything waiting on us." }],
  "calendar:event": [{ label: "Prep me for this meeting", instruction: "Prepare me for this meeting: who is in it, what is open with them (deals, projects, invoices, tasks, notes linked to it or to them), and what to raise. Publish it as a briefing card linked to the meeting." }],
  "projects:project": [{ label: "Plan the next phase", instruction: "Read this project's plan with projects_plan and propose the tasks for its next phase. Ask me before adding them." }],
  "finance:invoice": [{ label: "Draft a reminder", instruction: "Draft a short, polite payment reminder email for this invoice for me to review. Don't send anything.", when: (r) => r.status === "sent" && Number(r.balance ?? 0) > 0 }],
};

async function askAboutRecord(ref: string, title: string, instruction: string) {
  // The record goes in the turn's context block; the chat shows the instruction and the record's title, never its id.
  const parts = ref.split(":");
  const name = title.slice(0, 200);
  const record = { kind: parts.slice(0, 2).join(":"), id: parts.slice(2).join(":"), title: name || undefined };
  try { await askAgent(name ? `${instruction}\n\nAbout: ${name}` : instruction, record); }
  catch (e) { toast.error(`Couldn't send that to your agent: ${(e as Error).message}`); }
}

/** The record type's commands as quiet buttons; nothing when it has none. */
export function RecordAgentActions({ refStr, title, className, facts }: { refStr: string; title: string; className?: string; facts?: Record<string, unknown> }) {
  const type = refStr.split(":").slice(0, 2).join(":");
  // A command that doesn't fit the record's state is left out (a payment reminder on a void invoice; unslop review).
  const commands = (COMMANDS[type] ?? []).filter((c) => !c.when || (facts && c.when(facts)));
  if (!commands.length) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-1.5", className)} role="group" aria-label="Ask your agent">
      {commands.map((c) => (
        <button key={c.label} type="button" onClick={() => void askAboutRecord(refStr, title, c.instruction)}
          className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-line px-2.5 text-[12.5px] font-medium text-ink-muted transition-colors hover:border-line-strong hover:text-ink">
          <Bot size={13} aria-hidden className="text-ink-faint" />{c.label}
        </button>
      ))}
    </div>
  );
}

const WHO: Record<RecordActivity["actions"][number]["actor"], string> = { human: "You", agent: "Agent", system: "Dayline", client: "An AI app" };
/** A change-feed verb as a few plain words: "tasks.task.completed" → "completed", "crm.deal.stage_changed" → "changed the stage". */
function verbWords(verb: string): string {
  const last = verb.split(".").pop() ?? verb;
  const words: Record<string, string> = {
    created: "created it", updated: "updated it", completed: "completed it", deleted: "moved it to trash", restored: "restored it",
    assigned: "gave it to the agent", stage_changed: "changed the stage", pinned: "pinned it", publish: "published it", update: "updated it",
    approve: "approved it", deny: "denied it", snooze: "snoozed it", dismissed: "dismissed it", done: "marked it done", retry: "retried it", sweep: "tidied it",
    // The rest of the Inbox's verbs (QA 2026-11-30 saw "You edit" and "Agent deduped").
    edit: "edited it", deduped: "updated it", suppressed: "held back a repeat", executed: "carried it out", reopen: "reopened it", turn_ended: "stopped without confirming",
  };
  if (verb === "link.created") return "linked something to it";
  if (verb === "link.deleted") return "removed a link";
  return words[last] ?? last.replace(/_/g, " ");
}

/**
 * The record's activity (FR-AI-2), calm and folded by default: one quiet line with the count; opened, the
 * open cards about it first, then who did what and when. One read (workspace_activity), loaded on open.
 */
export function RecordActivityPanel({ refStr }: { refStr: string }) {
  const { ws } = useSession();
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ["activity", ws.id, refStr],
    queryFn: () => api.op(ws.id, "workspace_activity", { ref: refStr, limit: 15 }),
    staleTime: 15_000,
  });
  const actions = q.data?.actions ?? [];
  const cards = q.data?.openCards ?? [];
  const count = actions.length + cards.length;
  if (!q.data?.found || count === 0) return null;
  return (
    <section aria-label="Activity" className="flex flex-col gap-1.5">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1.5 self-start text-[12.5px] font-medium text-ink-faint transition-colors hover:text-ink-muted">
        <ChevronDown size={13} aria-hidden className={cn("transition-transform duration-200", !open && "-rotate-90")} />
        Activity<span className="tabular-nums">· {count}</span>
        {cards.length > 0 && <span className="ml-1 rounded-full bg-panel-sunk px-1.5 text-[11px] text-ink-muted">{cards.length} active {cards.length === 1 ? "card" : "cards"}</span>}
      </button>
      {open && (
        <ul className="m-0 flex list-none flex-col gap-0.5 border-l border-line p-0 pl-3">
          {cards.map((c) => {
            const href = hrefOf(c.ref);
            return (
              <li key={c.ref} className="text-[12.5px] leading-6 text-ink-muted">
                Card: {href ? <a href={href} className="font-medium text-ink underline-offset-2 hover:underline">{c.title}</a> : <span className="font-medium text-ink">{c.title}</span>}
              </li>
            );
          })}
          {actions.map((a, i) => (
            <li key={i} className="flex items-baseline justify-between gap-3 text-[12.5px] leading-6 text-ink-muted">
              <span className="min-w-0 truncate"><span className={cn(a.actor === "agent" && "text-ink")}>{WHO[a.actor]}</span> {a.verb.startsWith("link.") && a.title ? `${a.verb === "link.created" ? "linked" : "unlinked"} ${a.title}` : verbWords(a.verb)}</span>
              <span className="shrink-0 tabular-nums text-ink-faint">{relative(a.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
