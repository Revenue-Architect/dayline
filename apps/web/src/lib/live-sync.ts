import { useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { Card } from "@dayline/contracts";
import { onAgentRun } from "./agent-run";
import { onChatEvent, resetLiveTurns } from "./chat-live";
import { REFRESH_ON_LINK } from "./module-registry";
import { openStream } from "./stream";

/**
 * The live stream, kept open while there is a workspace, and what each event refreshes in the query cache.
 * `setLive` follows the connection; `go` opens an address in the app.
 */
export function useLiveSync(ws: { id: string } | undefined, qc: QueryClient, setLive: (live: boolean) => void, go: (href: string) => void) {
  useEffect(() => {
    if (!ws) return;
    return openStream({
      card: (c: Card) => {
        // A note can link a card: a renamed card refreshes the open note's chips (Codex review).
        qc.invalidateQueries({ queryKey: ["notes", ws.id, "context"] });
        qc.setQueriesData({ queryKey: ["inbox", ws.id] }, (old: unknown) => {
          if (!old || typeof old !== "object") return old;
          if ("cards" in old && Array.isArray((old as { cards: Card[] }).cards)) {
            return { ...(old as { cards: Card[] }), cards: mergeCard((old as { cards: Card[] }).cards, c) };
          }
          if ("pages" in old && Array.isArray((old as { pages: { cards: Card[]; nextCursor: string | null }[] }).pages)) {
            const inf = old as { pages: { cards: Card[]; nextCursor: string | null }[]; pageParams: unknown[] };
            const found = inf.pages.some((p) => p.cards.some((x) => x.id === c.id));
            return {
              ...inf,
              pages: inf.pages.map((p, idx) => (found
                ? { ...p, cards: p.cards.map((x) => (x.id === c.id ? c : x)) }
                : idx === 0 ? { ...p, cards: [c, ...p.cards] } : p)),
            };
          }
          return old;
        });
        qc.invalidateQueries({ queryKey: ["inbox", ws.id] });
        // A CRM record's timeline shows linked cards (M9); a record's activity lists its open cards (FR-AI-2).
        qc.invalidateQueries({ queryKey: ["crm", ws.id] });
        qc.invalidateQueries({ queryKey: ["activity", ws.id] });
      },
      reset: () => { resetLiveTurns(); void qc.invalidateQueries(); },
      status: setLive,
      chat: (e) => {
        // A finished turn may have changed what the Agent screen shows (its last run, errors, the log).
        if (e.type === "turn.ended") { qc.invalidateQueries({ queryKey: ["agent-status", ws.id] }); qc.invalidateQueries({ queryKey: ["agent-activity", ws.id] }); }
        onChatEvent(e, (sid) => sid === "*sessions" ? qc.invalidateQueries({ queryKey: ["sessions", ws.id] }) : (qc.invalidateQueries({ queryKey: ["history", ws.id, sid] }), qc.invalidateQueries({ queryKey: ["sessions", ws.id] })));
      },
      runtime: () => qc.invalidateQueries({ queryKey: ["runtime", ws.id] }),
      agentRun: (e) => onAgentRun(ws.id, qc, e, go),
      // A module record changed (by a person, the agent or another tab): refetch that module's views.
      entity: (e) => {
        qc.invalidateQueries({ queryKey: [e.module, ws.id] });
        // A CRM record shows its linked tasks, notes and links (next step, timeline), so those changes refresh it too (M9).
        if (e.module === "tasks" || e.module === "notes" || e.module === "workspace") qc.invalidateQueries({ queryKey: ["crm", ws.id] });
        if (e.module === "tasks") qc.invalidateQueries({ queryKey: ["calendar", ws.id, "load"] });
        // A project's progress and next milestone come from its linked tasks (ADR-043).
        if (e.module === "tasks" || e.module === "workspace") qc.invalidateQueries({ queryKey: ["projects", ws.id] });
        // A note lists its linked records by title: a renamed task, deal or invoice refreshes those chips (Haiku QA Lena).
        // (Workspace and link events already refresh every notes query below.)
        if (e.module !== "notes" && e.module !== "workspace" && !e.verb?.startsWith("link.")) qc.invalidateQueries({ queryKey: ["notes", ws.id, "context"] });
        // A link made elsewhere changes which tasks a record lists (a project's, a deal's).
        if (e.module === "workspace") qc.invalidateQueries({ queryKey: ["tasks", ws.id] });
        // A link, made on its own or with a new record, shows on both ends: refresh every record page (Codex L5).
        if (e.module === "workspace" || e.verb?.startsWith("link.")) for (const m of REFRESH_ON_LINK) qc.invalidateQueries({ queryKey: [m, ws.id] });
        qc.invalidateQueries({ queryKey: ["activity", ws.id] });
      },
      // A module switched on or off changes what every page, link list and search may show (Codex L4).
      modules: () => { void qc.invalidateQueries(); },
    });
  }, [ws?.id, qc]);
}

function mergeCard(list: Card[], c: Card): Card[] {
  const i = list.findIndex((x) => x.id === c.id);
  if (i === -1) return [c, ...list];
  const next = list.slice(); next[i] = c; return next;
}
