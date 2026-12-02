import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleDot, Mail, MessageSquarePlus, NotebookPen, Phone, Users } from "lucide-react";
import type { ActivityKind, Engagement } from "@dayline/contracts";
import { Alert, Button, Textarea, cn } from "@dayline/ui";
import { api } from "../lib/api";
import { newKey } from "../lib/key";
import { relative } from "../lib/time";
import { useSession } from "../lib/session";

/** The four kinds of logged conversation (spec 2026-12-01 §3.1, K7), each with its glyph. */
export const ACTIVITY: Record<ActivityKind, { label: string; icon: ReactNode }> = {
  call: { label: "Call", icon: <Phone size={14} aria-hidden /> },
  meeting: { label: "Meeting", icon: <Users size={14} aria-hidden /> },
  email: { label: "Email", icon: <Mail size={14} aria-hidden /> },
  note: { label: "Note", icon: <NotebookPen size={14} aria-hidden /> },
};
const KINDS = Object.keys(ACTIVITY) as ActivityKind[];

/**
 * "Log" on a person, company or deal: one button that grows into a small form in place (four kind chips, a summary,
 * "just now" as the time). Nothing is saved until Log is pressed (ADR-050).
 */
export function LogActivity({ about, onLogged }: { about: string; onLogged: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<ActivityKind>("call");
  const [summary, setSummary] = useState("");
  const log = useMutation({
    mutationFn: () => api.op(ws.id, "crm_log_activity", { about, kind, summary: summary.trim(), idempotency_key: newKey() }),
    onSuccess: () => { setOpen(false); setSummary(""); qc.invalidateQueries({ queryKey: ["crm", ws.id] }); onLogged(); },
  });
  if (!open) return <Button size="sm" className="self-start" onClick={() => { log.reset(); setOpen(true); }}><MessageSquarePlus size={14} aria-hidden />Log</Button>;
  return (
    <form className="dl-log-form flex flex-col gap-2.5 rounded-[14px] bg-panel-sunk p-3" aria-label="Log a conversation"
      onSubmit={(e) => { e.preventDefault(); if (summary.trim() && !log.isPending) log.mutate(); }}>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Kind">
        {KINDS.map((k) => (
          <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}
            className={cn("inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] font-semibold transition-colors", kind === k ? "bg-ink text-on-primary" : "bg-card text-ink-muted hover:text-ink")}>
            {ACTIVITY[k].icon}{ACTIVITY[k].label}
          </button>
        ))}
      </div>
      <Textarea autoFocus aria-label="What was said" placeholder="What was said, in a line or two" className="min-h-16 bg-card" maxLength={2000} value={summary}
        onChange={(e) => setSummary(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } if (e.key === "Escape") setOpen(false); }} />
      {log.error && <Alert variant="error">{(log.error as Error).message}</Alert>}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" variant="primary" disabled={!summary.trim() || log.isPending}>Log</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
        <span className="ml-auto text-xs text-ink-faint">Just now</span>
      </div>
    </form>
  );
}

const ENGAGEMENT: Record<Engagement, string> = { active: "Active", cooling: "Cooling", quiet: "Quiet", none: "No touches" };

/**
 * How recently someone was in touch (K8), from logged activities only: one dot in full ink when active, muted when
 * cooling, faint when quiet, nothing when there is no touch, always with its word for screen readers. Ink, never hue.
 */
export function EngagementMark({ engagement, lastTouchAt }: { engagement: Engagement; lastTouchAt: string | null }) {
  if (engagement === "none") return null;
  return (
    <span className="inline-flex items-center gap-1" title={ENGAGEMENT[engagement]}>
      <CircleDot size={12} aria-hidden className={cn(engagement === "active" ? "text-ink" : engagement === "cooling" ? "text-ink-muted" : "text-ink-faint")} />
      <span className="sr-only">{ENGAGEMENT[engagement]}. </span>
      {lastTouchAt && <span>Last touch {relative(lastTouchAt)}</span>}
    </span>
  );
}
export const engagementLabel = (e: Engagement) => ENGAGEMENT[e];
