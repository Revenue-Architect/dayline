import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { Command } from "cmdk";
import {
  Bot, Building2, CalendarDays, FileText, Handshake, Inbox as InboxIcon, LayoutDashboard, ListChecks, MessageSquarePlus, MessagesSquare,
  NotebookPen, Plus, Search, Settings, UserRound, FolderKanban, Receipt,
} from "lucide-react";
import type { Deal, Note, Person, Task } from "@dayline/contracts";
import { toast, useMorphCard } from "@dayline/ui";
import { api } from "../lib/api";
import { askAgent } from "../lib/ask";
import { newKey } from "../lib/key";
import { useModules } from "../lib/modules";
import { createdToast } from "../lib/created";
import { useSession } from "../lib/session";
import { useMedia } from "../lib/media";
import { plainText } from "../lib/plain";
import { hrefOf } from "../genui/href";
import { parseQuickAdd, quickAddFields, quickAddLabel } from "../lib/quick-add";
import { RECORDS } from "../lib/module-registry";
import { kindMeta } from "./LinkPicker";

type View = "bar" | "open";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
const SEARCH_SHORTCUT = isMac ? "⌘K" : "Ctrl K";

const MODULE_ICON: Record<string, ReactNode> = {
  tasks: <ListChecks size={15} aria-hidden />,
  notes: <NotebookPen size={15} aria-hidden />,
  inbox: <InboxIcon size={15} aria-hidden />,
  calendar: <CalendarDays size={15} aria-hidden />,
  views: <LayoutDashboard size={15} aria-hidden />,
  crm: <Handshake size={15} aria-hidden />,
  projects: <FolderKanban size={15} aria-hidden />,
  finance: <Receipt size={15} aria-hidden />,
};

/** Debounce a fast-changing value (the search text) so each keystroke doesn't start a query. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

/**
 * "Search, or create anything" at the top of the app (founder, 2026-11-29). One pill that grows into
 * its results card (the same shared-geometry morph as "+ New"), and ⌘K / Ctrl K from anywhere. It finds
 * records across every enabled module through Dayline's own federated search (`workspace_search`, ADR-030),
 * goes to a page, creates a task or note from what was typed, or hands the text to the agent. cmdk gives
 * the list its keyboard and screen-reader behaviour; results come from the server, so cmdk's own
 * filtering is off.
 */
/** A hit's snippet as words: no record ids (crd_…, tsk_…), no half words at the cut (unslop review). */
function readableSnippet(raw: string) {
  const t = plainText(raw.replace(/<\/?b>/g, "")).replace(/\(?\b[a-z]{2,5}_[0-9a-hjkmnp-tv-z]{26}\b\)?/g, "").replace(/\s{2,}/g, " ").trim();
  return t.length > 120 ? t.slice(0, 120).replace(/\s+\S*$/, "") + "…" : t;
}

export function UniversalSearch() {
  const { ws, drawer } = useSession();
  const phone = useMedia("(max-width: 767px)");
  const sheet = phone && drawer;
  const { on } = useModules();
  const qc = useQueryClient();
  const router = useRouter();
  const id = useId();
  const [view, setView] = useState<View>("bar");
  const [q, setQ] = useState("");
  const after = useRef<(() => void) | null>(null);
  const viewNow = useRef<View>("bar");
  viewNow.current = view;
  // Close, then run `then` once the card has folded back; if it is already folded, run it now (QA Q8).
  const close = (then?: () => void) => {
    if (viewNow.current === "bar") { setQ(""); then?.(); return; }
    after.current = then ?? null; setView("bar");
  };

  const create = useMutation({
    mutationFn: async (kind: "task" | "task-undated" | "note" | "person" | "company" | "deal") => {
      const title = text;
      if (kind === "task" || kind === "task-undated") {
        // The dated item sends exactly what it showed; "without a date" sends the text as typed.
        const q = kind === "task" ? taskParse : null;
        const r = await api.op(ws.id, "tasks_create", { ...(q ? quickAddFields(q) : { title }), idempotency_key: newKey() });
        createdToast(ws.id, "Task added", { kind: "task", id: r.task.id, version: r.task.version }, () => qc.invalidateQueries({ queryKey: ["tasks", ws.id] }));
        return RECORDS.tasks.task.href(r.task.id);
      }
      if (kind === "person") {
        const r = await api.op(ws.id, "crm_person_create", { name: title, idempotency_key: newKey() });
        createdToast(ws.id, "Person added", { kind: "crm", ref: r.person.ref, version: r.person.version }, () => qc.invalidateQueries({ queryKey: ["crm", ws.id] }));
        return RECORDS.crm.person.href(r.person.id);
      }
      if (kind === "company") {
        const r = await api.op(ws.id, "crm_company_create", { name: title, idempotency_key: newKey() });
        createdToast(ws.id, "Company added", { kind: "crm", ref: r.company.ref, version: r.company.version }, () => qc.invalidateQueries({ queryKey: ["crm", ws.id] }));
        return RECORDS.crm.company.href(r.company.id);
      }
      if (kind === "deal") {
        const r = await api.op(ws.id, "crm_deal_create", { title, stage: "lead", idempotency_key: newKey() });
        createdToast(ws.id, "Deal added", { kind: "crm", ref: r.deal.ref, version: r.deal.version }, () => qc.invalidateQueries({ queryKey: ["crm", ws.id] }));
        return RECORDS.crm.deal.href(r.deal.id);
      }
      const r = await api.op(ws.id, "notes_create", { title, body: "", idempotency_key: newKey() });
      createdToast(ws.id, "Note added", { kind: "note", id: r.note.id, version: r.note.version }, () => qc.invalidateQueries({ queryKey: ["notes", ws.id] }));
      return RECORDS.notes.note.href(r.note.id);
    },
    onSuccess: (href, kind) => {
      qc.invalidateQueries({ queryKey: [kind === "task" || kind === "task-undated" ? "tasks" : kind === "note" ? "notes" : "crm", ws.id] });
      close(() => router.history.push(href));
    },
  });
  const busy = create.isPending;
  const busyNow = useRef(false);
  busyNow.current = busy;
  // On a phone the Assistant sheet is modal: the search folds away when it opens (QA Q7).
  useEffect(() => { if (sheet) setView("bar"); }, [sheet]);

  const card = useMorphCard<View>({
    rest: "bar", value: view, dismissible: !busy,
    onValueChange: setView,
    onRest: (at) => {
      if (at !== "bar") return;
      const then = after.current; after.current = null;
      setQ(""); create.reset();
      then?.();
    },
  });

  // ⌘K / Ctrl K opens it from anywhere, and closes it again.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "k" || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      e.preventDefault();
      // Not while a create is saving (it opens its record when done), nor behind the phone's modal Assistant (QA Q7, Q8).
      if (busyNow.current || document.querySelector(".shell.sheet-open")) return;
      setView((v) => (v === "bar" ? "open" : "bar"));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const term = useDebounced(q.trim(), 160);
  const chatList = useQuery({ queryKey: ["sessions", ws.id], queryFn: () => api.sessions(ws.id), enabled: view === "open", staleTime: 30_000, retry: false });
  const hits = useQuery({
    queryKey: ["workspace_search", ws.id, "universal", term],
    enabled: view === "open" && term.length > 0,
    placeholderData: keepPreviousData,
    queryFn: () => api.op(ws.id, "workspace_search", { query: term, modules: ["tasks", "notes", "inbox", "views", "crm", "projects", "finance", "calendar"].filter(on), limit: 12 }),
  });
  // Only results for exactly what is typed now: never the last query's while the next is on its way (QA Q2), and
  // only records that have a page to open (a calendar event has none yet, QA Q4).
  const current = !!term && term === q.trim() && !hits.isPlaceholderData;
  const results = current ? (hits.data?.results ?? []).filter((h) => hrefOf(h.ref) && on(h.module)) : [];
  // The highlight starts on the best match once results arrive, so Enter opens the record rather than creating one.
  // The arrow keys move the highlight within the list as it is now; a new list starts on its first item.
  const [picked, setPicked] = useState<{ list: string; value: string } | null>(null);
  const firstRef = results[0]?.ref;

  const go = (href: string) => close(() => router.history.push(href));
  const pages: { key: string; label: string; href: string; icon: ReactNode; show: boolean }[] = [
    { key: "today", label: "Today", href: "/", icon: <CalendarDays size={15} aria-hidden />, show: on("tasks") || on("notes") || on("calendar") },
    { key: "inbox", label: "Inbox", href: "/inbox", icon: <InboxIcon size={15} aria-hidden />, show: true },
    { key: "calendar", label: "Calendar", href: "/calendar", icon: <CalendarDays size={15} aria-hidden />, show: on("calendar") },
    { key: "tasks", label: "Tasks", href: "/tasks", icon: <ListChecks size={15} aria-hidden />, show: on("tasks") },
    { key: "notes", label: "Notes", href: "/notes", icon: <NotebookPen size={15} aria-hidden />, show: on("notes") },
    { key: "views", label: "Dashboards", href: "/views", icon: <LayoutDashboard size={15} aria-hidden />, show: on("views") },
    { key: "crm", label: "CRM", href: "/crm", icon: <Handshake size={15} aria-hidden />, show: on("crm") },
    { key: "projects", label: "Projects", href: "/projects", icon: <FolderKanban size={15} aria-hidden />, show: on("projects") },
    { key: "finance", label: "Finance", href: "/finance", icon: <Receipt size={15} aria-hidden />, show: on("finance") },
    { key: "chat", label: "Chat", href: "/chat", icon: <MessagesSquare size={15} aria-hidden />, show: true },
    { key: "agent", label: "Agent", href: "/chat?agent=overview", icon: <Bot size={15} aria-hidden />, show: true },
    { key: "settings", label: "Settings", href: "/settings", icon: <Settings size={15} aria-hidden />, show: true },
  ];
  const needle = q.trim().toLowerCase();
  // Chats by title, so a chat can be found and opened from anywhere (chat gaps doc, K6).
  const matchingChats = needle.length >= 2 ? (chatList.data?.items ?? []).filter((s) => (s.title ?? "").toLowerCase().includes(needle)).slice(0, 5) : [];
  const matchingPages = pages.filter((p) => p.show && (!needle || p.label.toLowerCase().includes(needle)));
  // "New person: Lena" (or task, note, company, deal) means that command, for the name after the colon (visual pass, 2026-11-29).
  const prefixed = /^new (task|note|person|company|deal):\s*(.+)$/i.exec(q.trim());
  const text = prefixed ? prefixed[2]!.trim() : q.trim();
  const prefixKind = prefixed ? (prefixed[1]!.toLowerCase() as "task" | "note" | "person" | "company" | "deal") : null;
  // A date in the task text ("Call Sam tomorrow 3pm") is read from the text after any "New task:" prefix and
  // shown on the item; a second item keeps it as typed (plan 2026-11-29 D9). Search and Ask use the raw text.
  const taskParse = on("tasks") && (!prefixKind || prefixKind === "task") && text ? parseQuickAdd(text, ws.timezone) : null;
  // The highlight starts on the first item shown: the typed command, else the best record, else a chat with that title, else the first
  // create, else the first page; so Enter always does the obvious thing (visual pass, 2026-11-29).
  const firstCreate = (["task", "note", "person", "deal"] as const).find((k) => (k === "task" ? on("tasks") : k === "note" ? on("notes") : on("crm")));
  const firstValue = prefixKind ? `create:${prefixKind}`
    : firstRef ? `r:${firstRef}`
    : matchingChats[0] ? `chat:${matchingChats[0].id}`
    : text ? (firstCreate ? `create:${firstCreate}` : "ask")
    : matchingPages[0] ? `page:${matchingPages[0].key}` : "";
  // A picked item that is no longer shown (the date was typed away) falls back to the first item.
  const selected = picked && picked.list === firstValue && (picked.value !== "create:task-undated" || taskParse) ? picked.value : firstValue;
  // Forget that pick once its item is gone, so a date typed again doesn't bring the old choice back.
  useEffect(() => { if (!taskParse && picked?.value === "create:task-undated") setPicked(null); }, [taskParse, picked]);
  // cmdk also reports a highlight of its own when its items change under it: typing "New note: …" fast could end on "Ask
  // your agent", and Enter sent it there. Only the arrow keys and the pointer pick; anything else is answered with the
  // first item again. It listens only when `value` changes, so a trailing space (it trims) says the same value anew.
  const byHand = useRef(false);
  const hand = () => { byHand.current = true; setTimeout(() => { byHand.current = false; }, 0); };
  const [said, setSaid] = useState(0);
  const setSelected = (value: string) => { if (byHand.current) setPicked({ list: firstValue, value }); else setSaid((n) => n + 1); };

  return (
    <div className="dl-morph-scene search-scene">
      <button
        {...card.props("bar")}
        type="button"
        className="dl-morph-pill search-pill"
        aria-haspopup="dialog"
        aria-expanded={card.open}
        aria-controls={card.open ? `${id}-search` : undefined}
        aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"}
        onClick={() => setView("open")}
      >
        <Search size={15} aria-hidden />
        <span className="search-pill-text">Search, or create anything…</span>
        <kbd className="search-kbd">{SEARCH_SHORTCUT}</kbd>
      </button>

      <div {...card.props("open")} id={`${id}-search`} className="dl-morph-card search-card" role="dialog" aria-label="Search" data-keeps-cards="">
        <Command shouldFilter={false} loop label="Search, or create anything" onPointerMoveCapture={hand}
          onKeyDownCapture={(e) => { if (["ArrowDown", "ArrowUp", "Home", "End", "n", "p", "j", "k"].includes(e.key) && (e.key.length > 1 || e.ctrlKey)) hand(); }} value={selected + (said % 2 ? " " : "")} onValueChange={setSelected}>
          <div className="search-input-row">
            <Search size={16} aria-hidden className="shrink-0 text-ink-faint" />
            <Command.Input data-autofocus value={q} onValueChange={(v) => { setQ(v); setPicked(null); }} placeholder="Search, or create anything…" className="search-input" />
            <kbd className="search-kbd search-kbd--light">Esc</kbd>
          </div>
          <Command.List className="search-list">
            {create.error && <p role="alert" className="search-error">{(create.error as Error).message}</p>}
            {current && hits.error && <p role="alert" className="search-error">Couldn't search your records: {(hits.error as Error).message}</p>}
            {text && hits.isFetching && !results.length && <Command.Loading><div className="search-empty">Searching…</div></Command.Loading>}
            {text && !prefixKind && results.length > 0 && (
              <Command.Group heading="Results">
                {results.map((h) => (
                  <Command.Item key={h.ref} value={`r:${h.ref}`} disabled={busy} onSelect={() => go(hrefOf(h.ref)!)} className="search-item">
                    {MODULE_ICON[h.module] ?? <FileText size={15} aria-hidden />}
                    <span className="min-w-0 flex-1">
                      <span className="search-item-title">{h.title}</span>
                      <span className="search-item-snippet">{kindMeta(h.ref).label}{h.snippet ? ` · ${readableSnippet(h.snippet)}` : ""}</span>
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
            {/* Something that already exists comes before making a new one (a11y QA: Enter created a task over a matching chat). */}
            {matchingChats.length > 0 && (
              <Command.Group heading="Chats">
                {matchingChats.map((s) => (
                  <Command.Item key={s.id} value={`chat:${s.id}`} disabled={busy} onSelect={() => close(() => void router.navigate({ to: "/chat", search: { c: s.id } }))} className="search-item">
                    <MessagesSquare size={15} aria-hidden /><span className="search-item-title">{s.title || "Untitled"}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}            {text && (
              <Command.Group heading="Create">
                {on("tasks") && (!prefixKind || prefixKind === "task") && (
                  <Command.Item value="create:task" disabled={busy} onSelect={() => create.mutate("task")} className="search-item">
                    <Plus size={15} aria-hidden />
                    {/* The date sits outside the title's ellipsis, so a long title never hides it (Codex review). */}
                    {taskParse
                      ? <><span className="search-item-title min-w-0">New task: <b>{taskParse.title}</b></span><span className="shrink-0 text-xs text-ink-muted">{quickAddLabel(taskParse, ws.timezone)}</span></>
                      : <span className="search-item-title">New task: <b>{text}</b></span>}
                  </Command.Item>
                )}
                {taskParse && (
                  <Command.Item value="create:task-undated" disabled={busy} onSelect={() => create.mutate("task-undated")} className="search-item">
                    <Plus size={15} aria-hidden /><span className="search-item-title">New task without a date: <b>{text}</b></span>
                  </Command.Item>
                )}
                {on("notes") && (!prefixKind || prefixKind === "note") && (
                  <Command.Item value="create:note" disabled={busy} onSelect={() => create.mutate("note")} className="search-item">
                    <Plus size={15} aria-hidden /><span className="search-item-title">New note: <b>{text}</b></span>
                  </Command.Item>
                )}
                {on("crm") && (!prefixKind || prefixKind === "person") && (
                  <Command.Item value="create:person" disabled={busy} onSelect={() => create.mutate("person")} className="search-item">
                    <UserRound size={15} aria-hidden /><span className="search-item-title">New person: <b>{text}</b></span>
                  </Command.Item>
                )}
                {on("crm") && (!prefixKind || prefixKind === "company") && (
                  <Command.Item value="create:company" disabled={busy} onSelect={() => create.mutate("company")} className="search-item">
                    <Building2 size={15} aria-hidden /><span className="search-item-title">New company: <b>{text}</b></span>
                  </Command.Item>
                )}
                {on("crm") && (!prefixKind || prefixKind === "deal") && (
                  <Command.Item value="create:deal" disabled={busy} onSelect={() => create.mutate("deal")} className="search-item">
                    <Handshake size={15} aria-hidden /><span className="search-item-title">New deal: <b>{text}</b></span>
                  </Command.Item>
                )}
                <Command.Item value="ask" disabled={busy} onSelect={() => close(() => {
                  // A request that couldn't be sent comes back to the search, with the reason (QA Q9).
                  askAgent(text).catch((err: Error) => {
                    let restored = false;
                    setQ((cur) => { if (cur.trim()) return cur; restored = true; return text; });
                    toast.error(`Couldn't send that to your agent: ${err.message}` + (restored ? ` Your text is back in the search (${SEARCH_SHORTCUT}).` : ` You asked: "${text}"`));
                  });
                })} className="search-item">
                  <MessageSquarePlus size={15} aria-hidden /><span className="search-item-title">Ask your agent: <b>{text}</b></span>
                </Command.Item>
              </Command.Group>
            )}

            {matchingPages.length > 0 && (
              <Command.Group heading="Go to">
                {matchingPages.map((p) => (
                  <Command.Item key={p.key} value={`page:${p.key}`} disabled={busy} onSelect={() => go(p.href)} className="search-item">
                    {p.icon}<span className="search-item-title">{p.label}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
          </Command.List>
        </Command>
      </div>
    </div>
  );
}
