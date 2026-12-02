import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { Bell, CalendarClock, Check, Hourglass, Link2, Minus, Plus, Repeat, X } from "lucide-react";
import type { Task } from "@dayline/contracts";
import { Alert, Badge, Button, Input, Morph, Separator, cn, toast, useMorphCard } from "@dayline/ui";
import { handedOverToast, trashedToast } from "../lib/created";
import { AgentTaskState } from "./AgentState";
import { api, ApiError } from "../lib/api";
import { newKey } from "../lib/key";
import { confirmDiscard, hasDraft, setDraft } from "../lib/drafts";
import { TITLE_CLOSE_ROOM, TaskForm, lengthLabel, repeatLabel, type TaskValues } from "./TaskForm";
import { ConfirmButton } from "./ConfirmButton";
import { RecordActivityPanel, RecordAgentActions } from "./RecordAssist";
import { LinkedRecords } from "./LinkedRecords";
import { dueText, isOverdue, shortWhen } from "../lib/time";
import { useSession } from "../lib/session";
import { linkedOf } from "../lib/context";

const priorityVariant = (p: 1 | 2 | 3) => (p === 1 ? "brand" : p === 2 ? "warn" : "neutral");

/**
 * Scroll the row up, at once and before the flight, by as much as its card would overflow the scroll area (and the
 * phone bar over it), never past the row's own top. Nothing moves after the card lands (founder, 2026-11-30); a card
 * opened low was left below the fold (persona QA, 2026-11-30), so inline cards make room too.
 */
function makeRoom(row: HTMLElement | null, card: HTMLElement | null) {
  if (!row || !card) return;
  const scrolls = (el: HTMLElement) => /(auto|scroll)/.test(getComputedStyle(el).overflowY);
  let scroller: HTMLElement | null = row.parentElement;
  while (scroller && !(scrolls(scroller) && scroller.scrollHeight > scroller.clientHeight)) scroller = scroller.parentElement;
  // A page too short to scroll yet still has a scroll area: the nearest one.
  if (!scroller) { scroller = row.parentElement; while (scroller && !scrolls(scroller)) scroller = scroller.parentElement; }
  const area = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
  const bar = document.getElementById("main-nav")?.getBoundingClientRect();
  const floor = Math.min(area.bottom, bar && bar.top > window.innerHeight / 2 ? bar.top : Infinity);
  const top = row.getBoundingClientRect().top;
  const shortfall = top + card.offsetTop + card.offsetHeight - (floor - 16);
  const delta = Math.min(shortfall, top - area.top - 8);
  if (delta <= 0) return;
  const sc = scroller ?? (document.scrollingElement as HTMLElement | null);
  if (!sc) return;
  // Near the end of a list there is nothing below to scroll onto until the card has grown: lend the missing room as
  // padding under the content (out of sight), taken back once the card rests in it (spaceBack).
  const room = sc.scrollHeight - sc.clientHeight - sc.scrollTop;
  if (delta > room) { const pad = parseFloat(getComputedStyle(sc).paddingBottom); sc.dataset.lentRoom = String(pad); sc.style.paddingBottom = `${pad + delta - room}px`; }
  sc.scrollBy({ top: delta, behavior: "instant" });
}

/** Take back the room makeRoom lent, as much of it as the grown card now fills, so nothing moves. */
function spaceBack() {
  for (const el of document.querySelectorAll<HTMLElement>("[data-lent-room]")) {
    const own = Number(el.dataset.lentRoom), lent = parseFloat(el.style.paddingBottom) - own;
    const spare = Math.min(lent, el.scrollHeight - el.clientHeight - el.scrollTop);
    if (spare >= lent) { el.style.paddingBottom = ""; delete el.dataset.lentRoom; } else if (spare > 0) el.style.paddingBottom = `${own + lent - spare}px`;
  }
}

/**
 * One task: a round check to complete it, the title, priority, tags, subtask progress, reminder and due
 * times. The title opens the task: the row grows in place into the task's card, its title flying into the
 * header (FluidKit Morph, founder's references 2026-11-28), and folds back on save or close. With `onSelect`,
 * opening also selects the task, so the Assistant can be asked about it (the drawer's `tasks:task` context).
 */
export function TaskRow({ task, selected, onSelect, openNow, onOpenedByLink, onClosed, inline = true, boxed }: {
  task: Task; selected?: boolean; onSelect?: () => void; openNow?: boolean; onOpenedByLink?: () => void;
  /** The open card folded back. */
  onClosed?: () => void;
  /**
   * The task opens in the list like an accordion, pushing what is below it down, never as a card on top of the other
   * rows (founder, 2026-11-30, for every list; first for notes and projects). Off only for a caller that wants the
   * floating card. Inside another record's box (a note, a project) the box grows with it, instead
   * of a card floating over it (founder, 2026-11-30: "morphs open the modal on top of the notes box"; spec §3).
   */
  inline?: boolean;
  /** Inside another record's box (a note, a project): the box is the card's edge, so the card is flat. In a list it keeps
   *  its own edge and shadow (founder, 2026-11-30: "it loses the task card's borders when it expands"). */
  boxed?: boolean;
}) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const done = task.status === "done";
  const cancelled = task.status === "cancelled";
  const closed = done || cancelled;
  const priority = task.priority ?? null;
  const tags = task.tags ?? [];
  const subtasks = task.subtasks ?? [];
  const doneSubtasks = subtasks.filter((s) => s.status === "done").length;

  const invalidate = () => qc.invalidateQueries({ queryKey: ["tasks", ws.id] });

  const toggle = useMutation({
    mutationFn: () => api.op(ws.id, "tasks_update", { task_id: task.id, expected_version: task.version, status: closed ? "open" : "done", idempotency_key: newKey() }),
    // Ticked inside its open card, the task moves to another section and remounts: fold it first, so ?task= goes too (Fable QA).
    // A tick takes the task out of Today's list: say so, with Undo (final QA: there was nowhere to untick it).
    onSuccess: (r) => { setView("row"); if (!closed) sayDone(r.task.version); },
    onSettled: invalidate,
  });
  /** Undo gives back the time it had, too: completing a planned task fills that in. */
  const sayDone = (version: number) => toast(`Done: ${task.title}`, { duration: 5000, action: { label: "Undo", onClick: () => void
    api.op(ws.id, "tasks_update", { task_id: task.id, expected_version: version, status: "open", actual_minutes: task.actualMinutes ?? null, idempotency_key: newKey() })
      .then(invalidate).catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`)) } });
  // Ticked in its open card with unsaved edits: they are saved with the tick, through the form, so nothing typed is lost.
  const ticking = useRef(false);
  const tick = () => {
    const form = view === "card" && formDirty ? document.getElementById(cardId)?.querySelector("form") : null;
    if (!form) { toggle.mutate(); return; }
    ticking.current = true;
    form.requestSubmit();
    ticking.current = false;
  };
  const overdue = !closed && task.dueAt && isOverdue(task.dueAt, !!task.dueAllDay, ws.timezone);
  const [view, setView] = useState<"row" | "card">("row");
  // The form is remade on each open, so it starts from the task as it is now.
  const [round, setRound] = useState(0);
  // The version the card opened on: an edit by the agent or another tab meanwhile is then a conflict,
  // never silently overwritten (the list refetches under an open card; Fable review, finding 2).
  const [base, setBase] = useState(task.version);
  const [subTitle, setSubTitle] = useState("");

  const save = useMutation({
    mutationFn: ({ tick: ticked, ...v }: TaskValues & { tick?: boolean }) => api.op(ws.id, "tasks_update", {
      task_id: task.id,
      expected_version: base,
      ...(ticked ? { status: closed ? "open" as const : "done" as const } : {}),
      title: v.title,
      notes: v.notes.trim() ? v.notes : null,
      due_at: v.dueAt,
      due_all_day: v.dueAllDay,
      reminder_at: v.reminderAt,
      priority: v.priority,
      tags: v.tags,
      assignee: v.assignee,
      planned_at: v.plannedAt,
      estimate_minutes: v.estimateMinutes,
      recurrence: v.recurrence,
      waiting_on: v.waitingOn,
      ...(v.blockedByAdd?.length ? { blocked_by_add: v.blockedByAdd } : {}),
      ...(v.blockedByRemove?.length ? { blocked_by_remove: v.blockedByRemove } : {}),
      idempotency_key: newKey(),
    }),
    onSuccess: (r, v) => {
      setView("row"); invalidate();
      if (v.tick && !closed) sayDone(r.task.version);
      if (v.assignee === "agent" && task.assignee !== "agent" && r.task.status === "open") handedOverToast(ws.id, r.task, invalidate);
    },
  });

  const addSubtask = useMutation({
    mutationFn: (t: string) => api.op(ws.id, "tasks_create", { title: t, parent_id: task.id, idempotency_key: newKey() }),
    onSuccess: () => { setSubTitle(""); invalidate(); },
  });
  const toggleSubtask = useMutation({
    mutationFn: (s: Task) => api.op(ws.id, "tasks_update", {
      task_id: s.id,
      expected_version: s.version,
      status: s.status === "done" || s.status === "cancelled" ? "open" : "done",
      idempotency_key: newKey(),
    }),
    onSettled: invalidate,
  });
  const removeSubtask = useMutation({
    mutationFn: (s: Task) => api.op(ws.id, "tasks_delete", { task_id: s.id, expected_version: s.version, idempotency_key: newKey() }),
    onSuccess: (res, s) => trashedToast(`"${s.title}" moved to trash`, () => api.op(ws.id, "tasks_restore", { task_id: s.id, expected_version: res.task.version, idempotency_key: newKey() }), invalidate),
    onSettled: invalidate,
  });
  const cancelTask = useMutation({
    mutationFn: () => api.op(ws.id, "tasks_update", {
      task_id: task.id,
      expected_version: task.version,
      status: cancelled ? "open" : "cancelled",
      idempotency_key: newKey(),
    }),
    onSuccess: () => { setView("row"); invalidate(); },
  });
  const deleteTask = useMutation({
    mutationFn: () => api.op(ws.id, "tasks_delete", { task_id: task.id, expected_version: task.version, idempotency_key: newKey() }),
    onSuccess: (res) => {
      setView("row"); invalidate();
      trashedToast(`"${task.title}" moved to trash`, () => api.op(ws.id, "tasks_restore", { task_id: task.id, expected_version: res.task.version, idempotency_key: newKey() }), invalidate);
    },
  });

  const busy = save.isPending || cancelTask.isPending || deleteTask.isPending;
  // A click selects the task (the URL and the Assistant follow); a link has already selected it.
  const openCard = (byLink = false) => {
    // Another card's unsaved edits: ask before this one opens and its selection hides them (Codex review). Only
    // where opening selects (Tasks): on Today, Notes or Projects nothing is folded, so nothing to ask (Fable review).
    if (!byLink && onSelect && !hasDraft(`task:${task.id}`) && !confirmDiscard()) return;
    save.reset(); addSubtask.reset(); toggleSubtask.reset(); removeSubtask.reset(); cancelTask.reset(); deleteTask.reset();
    setSubTitle(""); setRound((n) => n + 1); setBase(task.version); setShown(true); if (!byLink) onSelect?.(); setOpening(true);
  };
  // The card is laid out (hidden) first, so the page makes room for it before the flight: one movement, never a
  // scroll after the card has landed (founder, 2026-11-30: the title "jumps"; spec §1).
  const [opening, setOpening] = useState(false);
  useLayoutEffect(() => {
    if (!opening) return;
    setOpening(false);
    // In a list too, inline: a card opened low would otherwise grow below the fold (persona QA, 2026-11-30). Not inside
    // a note or project box: there the box grows with the card, and scrolling first would take the note away.
    if (!boxed) makeRoom(document.querySelector<HTMLElement>(`[data-task-row="${task.id}"]`), document.getElementById(cardId));
    setView("card");
  }, [opening]); // eslint-disable-line react-hooks/exhaustive-deps
  // A link to this task (search, a card's chip, the palette) opens it, growing from its row after a frame so
  // the morph has its origin; the parent hands each arrival over once (three testers expected it open, 2026-11-29).
  useEffect(() => {
    if (!openNow) return;
    // The arrival is consumed in the same frame it opens, so clearing it can't cancel the open.
    // Already open (picked again while editing): consume the arrival and keep the form as it is.
    // Its row comes into view first, so the card visibly grows from it (animation sweep, 2026-11-29).
    // Only for a closed card: an open one keeps the field being edited where it is.
    if (!card.open) document.querySelector(`[data-task-row="${task.id}"]`)?.scrollIntoView({ block: "nearest", behavior: "instant" });
    const f = requestAnimationFrame(() => { if (!card.open) openCard(true); onOpenedByLink?.(); });
    return () => cancelAnimationFrame(f);
  }, [openNow]); // eslint-disable-line react-hooks/exhaustive-deps
  // Another task was linked to while this one was open (a chip in its card): this one folds back first.
  const wasSelected = useRef(selected);
  useEffect(() => {
    if (wasSelected.current && selected === false && view === "card") setView("row");
    wasSelected.current = selected;
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps
  // The card closed (Escape, Cancel, Save, a press outside): the parent drops ?task= (unslop follow-up, 2026-11-30).
  const prevView = useRef(view);
  useEffect(() => {
    if (prevView.current === "card" && view === "row") onClosed?.();
    prevView.current = view;
  }, [view]); // eslint-disable-line react-hooks/exhaustive-deps
  // The form is in the page from opening until the card has folded back, so the fold carries it.
  const [shown, setShown] = useState(false);
  // Unsaved edits in the open card. A link elsewhere (another task in Search, a rail link, Back) asks before it
  // drops them, as a note does, and a press outside or Escape no longer folds the card; Cancel is the way to
  // discard (Haiku QA Theo; Codex review).
  const [formDirty, setFormDirty] = useState(false);
  useBlocker({
    disabled: !(view === "card" && formDirty),
    enableBeforeUnload: () => view === "card" && formDirty,
    shouldBlockFn: ({ current, next }) => {
      // Only on Tasks does this same card stay open for a link to its own task; from Today it would remount.
      if (current.pathname === "/tasks" && next.pathname === "/tasks" && (next.search as { task?: string }).task === task.id) return false;
      return !confirmDiscard();
    },
  });
  useEffect(() => { setDraft(`task:${task.id}`, view === "card" && formDirty); return () => setDraft(`task:${task.id}`, false); }, [view, formDirty, task.id]);
  const cardId = useId();
  // A newer version (the agent, another tab) while the card is open and untouched, or once its edits are undone:
  // show it, as an open clean note does (QA Sam, 2026-11-29). With unsaved edits the form stays, and saving is a
  // conflict. A field that had focus keeps it, with its selection, across the refresh (Codex, final review).
  const refocus = useRef<{ field: string; start: number | null; end: number | null } | null>(null);
  useEffect(() => {
    if (view !== "card" || formDirty || task.version === base) return;
    const at = document.activeElement as HTMLInputElement | null;
    const field = at && document.getElementById(cardId)?.contains(at) ? at.id.match(/-([a-z]+)$/)?.[1] : undefined;
    refocus.current = field ? { field, start: at!.selectionStart ?? null, end: at!.selectionEnd ?? null } : null;
    setRound((n) => n + 1);
    setBase(task.version);
  }, [view, formDirty, task.version, base, cardId]);
  useLayoutEffect(() => {
    const r = refocus.current;
    if (!r) return;
    refocus.current = null;
    const el = document.getElementById(cardId)?.querySelector<HTMLInputElement>(`[id$="-${r.field}"]`);
    el?.focus();
    if (el && r.start !== null) try { el.setSelectionRange(r.start, r.end); } catch { /* not a text field */ }
  }, [round, cardId]);
  // Search opened over the task (Ctrl K) and the Assistant (drawer or phone sheet) are used without folding the
  // task away, so its unsaved edits stay (Codex review, 2026-11-29). While the phone sheet is open the page under it
  // is inert, so a tap in its gutter keeps the task too (Codex dark mode review).
  const sceneRef = useRef<HTMLDivElement>(null);
  const flying = useRef(false);
  const viewNow = useRef(view);
  viewNow.current = view;
  const sceneEls = () => {
    const scene = sceneRef.current, row = scene?.querySelector<HTMLElement>("[data-task-row]"), cardEl = document.getElementById(cardId);
    return scene && row && cardEl ? { scene, row, card: cardEl } : null;
  };
  /** The scene at the height of the state it rests in (not during a flight, which sets it frame by frame). */
  const fitScene = () => {
    const els = sceneEls();
    if (!inline || !els || flying.current) return;
    els.scene.style.height = `${viewNow.current === "card" ? els.card.offsetHeight + els.card.offsetTop : els.row.offsetHeight}px`;
  };
  const card = useMorphCard({ rest: "row", value: view, onValueChange: setView, dismissible: !busy && !formDirty, scrollAtRest: false, keepFor: "[data-keeps-cards], #assistant-drawer, [aria-controls=\"assistant-drawer\"], .sheet-open", onRest: (at) => { flying.current = false; fitScene(); spaceBack(); if (at === "row") { setShown(false); setFormDirty(false); } },
    // Inline, the list moves with the card on the card's own spring: the box's height is set each frame from how far
    // the flight is (a CSS transition ran ahead of the card and left a gap, then a jump; founder, 2026-11-30).
    onProgress: (p, to) => {
      const els = sceneEls();
      if (!inline || !els) return;
      flying.current = true;
      // The flying shape's own bottom edge when it is there, so the rows below sit exactly under it.
      const shape = [...els.scene.children].find((e) => e.hasAttribute("data-fk-part") && (e as HTMLElement).style.width) as HTMLElement | undefined;
      if (shape) { els.scene.style.height = `${Math.max(els.row.offsetHeight, shape.getBoundingClientRect().bottom - els.scene.getBoundingClientRect().top)}px`; return; }
      const rowH = els.row.offsetHeight, cardH = els.card.offsetHeight + els.card.offsetTop;
      els.scene.style.height = `${Math.max(0, to === "card" ? rowH + (cardH - rowH) * p : cardH + (rowH - cardH) * p)}px`;
    } });
  // What the task is linked to (its project, deal, invoice, note), read once it opens. Linking happens from those
  // records' Link item, so no picker stacks inside this card (one-card morph).
  const ctx = useQuery({
    queryKey: ["tasks", ws.id, "context", task.ref],
    enabled: view !== "row",
    queryFn: () => api.op(ws.id, "workspace_get_context", { ref: task.ref }),
  });
  const saveError = save.error instanceof ApiError && save.error.code === "CONFLICT_STATE"
    ? "This task changed while you were editing (maybe your agent). Close and open it again to see the latest."
    : save.error ? (save.error as Error).message : null;
  const actionErr = addSubtask.error ?? toggleSubtask.error ?? removeSubtask.error ?? cancelTask.error ?? deleteTask.error;

  const hasMeta = priority !== null
    || cancelled
    || task.createdBy.startsWith("agent:")
    || task.assignee === "agent"
    || subtasks.length > 0
    || (task.dueAt && !closed)
    || (task.reminderAt && !closed)
    || (!closed && (task.plannedAt || task.recurrence || task.waitingOn || task.blocked))
    || tags.length > 0;

  // One check, the same in the row and in the open card's header: a shared piece, so it stays put (spec §1).
  const check = (
    <Morph.Match
      name="check"
      render={
        <button
          type="button"
          role="checkbox"
          aria-checked={done}
          aria-label={done ? `Mark "${task.title}" not done` : cancelled ? `Reopen "${task.title}"` : `Complete "${task.title}"`}
          disabled={toggle.isPending || save.isPending}
          onClick={tick}
          className={cn(
            // 22 px to see, 44 px to tap: the ::before pad widens the hit area without moving the layout.
            "relative mt-px grid size-[22px] shrink-0 place-items-center rounded-full border transition-[background-color,border-color,scale] duration-[160ms] ease-out active:scale-[0.92] motion-reduce:active:scale-100 before:absolute before:-inset-[11px] before:content-['']",
            done ? "border-ink bg-ink text-on-primary" : cancelled ? "border-line-strong bg-panel-sunk text-ink-faint" : "border-ink-faint bg-card text-transparent hover:border-ink-muted",
          )}
        />
      }
    >
      {cancelled ? <Minus size={12} strokeWidth={2.5} aria-hidden /> : <Check size={13} strokeWidth={3} aria-hidden />}
    </Morph.Match>
  );

  // Inline, the scene's height is the open state's (the card starts 6 px above the row), so what is below moves down
  // with the card as it grows and back as it folds: a layout animation, the third stated exception in
  // docs/08-ui-system.md §4. FluidKit owns the card; during a flight onProgress sets the height, at rest this does.
  useLayoutEffect(() => {
    if (!inline) return;
    const els = sceneEls();
    if (!els) return;
    fitScene();
    const ro = new ResizeObserver(() => fitScene());
    ro.observe(els.row); ro.observe(els.card);
    return () => ro.disconnect();
  }, [inline, view, cardId, task.id, shown]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div ref={sceneRef} className={cn("dl-morph-scene", inline && "task-scene--inline")}>
      <div {...card.props("row")} data-task-row={task.id} className={cn("flex items-start gap-3 rounded-[12px] border px-3 py-2.5 transition-[background-color,border-color] duration-150 ease-out", selected ? "border-ink bg-card shadow-card" : "border-transparent bg-panel hover:bg-panel-sunk")}>
        {check}
        {/* Title on its own line, details under it: stays readable in a narrow column (Notes beside the Assistant). */}
        <div className="min-w-0 flex-1">
          <button type="button" data-morph-return aria-haspopup="dialog" aria-expanded={card.open} aria-controls={card.open ? cardId : undefined} aria-current={selected || undefined}
            onClick={() => openCard()}
            className={cn("block w-full rounded-[6px] text-left font-medium [overflow-wrap:anywhere] hover:underline", closed && "text-ink-faint line-through")}>
            {/* The open card's Close sits where this room is, so the title wraps the same in both (spec §1). Inside the
                button: a button is its own formatting context, so a float beside it would push it down instead. */}
            {TITLE_CLOSE_ROOM}
            <Morph.Match name="title">{task.title}</Morph.Match>
          </button>
          {task.notes && <div className="truncate text-[12.5px] text-ink-muted">{task.notes}</div>}
          {hasMeta && (
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {priority !== null && <Badge variant={priorityVariant(priority)}>P{priority}</Badge>}
              {cancelled && <Badge variant="neutral">Cancelled</Badge>}
              {task.assignee === "agent" && !cancelled ? <AgentTaskState task={task} /> : task.createdBy.startsWith("agent:") && <Badge>By your agent</Badge>}
              {subtasks.length > 0 && (
                <span className="text-xs font-medium tabular-nums text-ink-muted" aria-label={`${doneSubtasks} of ${subtasks.length} subtasks done`}>
                  {doneSubtasks}/{subtasks.length}
                </span>
              )}
              {task.dueAt && !closed && <span className={cn("text-xs tabular-nums", overdue ? "font-semibold text-danger-ink" : "text-ink-muted")}>Due {dueText(task.dueAt, !!task.dueAllDay, ws.timezone)}</span>}
              {task.reminderAt && !closed && (
                <span className="inline-flex items-center gap-1 text-xs tabular-nums text-ink-muted">
                  <Bell size={12} aria-hidden />{shortWhen(task.reminderAt, ws.timezone)}
                </span>
              )}
              {/* Planning glyphs (spec 2026-12-01 §3.0): a block on the calendar, a repeat, who it waits on, a blocker. */}
              {task.plannedAt && !closed && (
                <span className="inline-flex items-center gap-1 text-xs tabular-nums text-ink-muted" title="Planned">
                  <CalendarClock size={12} aria-hidden /><span className="sr-only">Planned </span>{shortWhen(task.plannedAt, ws.timezone)} · {lengthLabel(task.estimateMinutes ?? 30)}
                </span>
              )}
              {task.recurrence && !closed && (
                <span className="inline-flex items-center gap-1 text-xs text-ink-muted" title={`Repeats: ${repeatLabel(task.recurrence)}`}>
                  <Repeat size={12} aria-hidden /><span className="sr-only">Repeats {repeatLabel(task.recurrence)}</span>
                </span>
              )}
              {task.waitingOn && !closed && (
                <span className="inline-flex min-w-0 items-center gap-1 text-xs text-ink-muted">
                  <Hourglass size={12} aria-hidden /><span className="sr-only">Waiting on </span><span className="truncate">{task.waitingOn}</span>
                </span>
              )}
              {task.blocked && !closed && (
                <span className="inline-flex items-center gap-1 text-xs text-ink-muted" title={`Waits for: ${task.blockedBy.filter((b) => !b.done).map((b) => b.title).join(", ")}`}>
                  <Link2 size={12} aria-hidden /><span className="sr-only">Blocked by {task.blockedBy.filter((b) => !b.done).map((b) => b.title).join(", ")}</span>
                </span>
              )}
              {tags.map((t) => <Badge key={t} variant="neutral" className="font-normal">{t}</Badge>)}
            </div>
          )}
        </div>
      </div>
      <div {...card.props("card")} id={cardId} className={cn("dl-morph-card task-card", inline && "task-card--inline", boxed && "task-card--boxed")} role="dialog" aria-label={`Task: ${task.title}`}>
        {/* The form is there only while the card is open or folding, not hidden in every row (Fable review, finding 9). */}
        {shown && (
          <>
            <TaskForm
              key={round}
              titleLead={check}
              taskId={task.id}
              blockers={task.blockedBy}
              initial={{
                title: task.title,
                notes: task.notes ?? "",
                dueAt: task.dueAt,
                dueAllDay: !!task.dueAllDay,
                reminderAt: task.reminderAt ?? null,
                priority,
                tags,
                assignee: task.assignee,
                plannedAt: task.plannedAt ?? null,
                estimateMinutes: task.estimateMinutes ?? null,
                recurrence: task.recurrence ?? null,
                waitingOn: task.waitingOn ?? null,
              }}
              submitLabel="Save" busy={save.isPending} error={saveError}
              onSubmit={(v) => (formDirty ? save.mutate({ ...v, tick: ticking.current }) : setView("row"))} onCancel={() => setView("row")} onDirtyChange={setFormDirty}
            />
            {/* Where the agent stands, and the one way on, as on the row (ADR-060). */}
            {task.agent && !cancelled && <div className="px-4 pb-3"><AgentTaskState task={task} /></div>}
            {!task.parentId && (
              <>
                <Separator />
                <div className="flex flex-col gap-2 px-4 py-3">
                  <div className="flex items-center justify-between text-[12.5px] font-semibold text-ink-muted">
                    <span>Subtasks</span>
                    {subtasks.length > 0 && <span className="tabular-nums text-xs font-normal text-ink-faint">{doneSubtasks}/{subtasks.length}</span>}
                  </div>
                  {subtasks.length > 0 && (
                    <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Subtasks">
                      {subtasks.map((s) => {
                        const sDone = s.status === "done";
                        const sClosed = sDone || s.status === "cancelled";
                        return (
                          <li key={s.id} className="flex items-center gap-2.5 rounded-[8px] px-1.5 py-1 hover:bg-panel-sunk">
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={sDone}
                              aria-label={sDone ? `Mark "${s.title}" not done` : `Complete "${s.title}"`}
                              disabled={toggleSubtask.isPending}
                              onClick={() => toggleSubtask.mutate(s)}
                              className={cn(
                                "relative grid size-[18px] shrink-0 place-items-center rounded-full border transition-[background-color,border-color,scale] duration-[160ms] ease-out active:scale-[0.92] motion-reduce:active:scale-100 before:absolute before:-inset-3 before:content-['']",
                                sDone ? "border-ink bg-ink text-on-primary" : "border-ink-faint bg-card text-transparent hover:border-ink-muted",
                              )}
                            >
                              <Check size={11} strokeWidth={3} aria-hidden />
                            </button>
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className={cn("text-sm [overflow-wrap:anywhere]", sClosed && "text-ink-faint line-through")}>{s.title}</span>
                              {s.agent && <AgentTaskState task={s} />}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Remove subtask "${s.title}"`}
                              disabled={removeSubtask.isPending}
                              onClick={() => removeSubtask.mutate(s)}
                            >
                              <X size={14} aria-hidden />
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  <form
                    className="flex gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const clean = subTitle.trim();
                      if (clean && !addSubtask.isPending) addSubtask.mutate(clean);
                    }}
                  >
                    <Input
                      aria-label="New subtask"
                      placeholder="Add a subtask"
                      value={subTitle}
                      onChange={(e) => setSubTitle(e.target.value)}
                      maxLength={300}
                      className="h-9"
                    />
                    <Button type="submit" size="sm" className="h-9" disabled={!subTitle.trim() || addSubtask.isPending}>
                      <Plus size={14} aria-hidden />Add
                    </Button>
                  </form>
                </div>
              </>
            )}
            <Separator />
            <div className="flex flex-col gap-2.5 px-4 py-3">
              <LinkedRecords linked={linkedOf(ctx.data)} />
              <RecordAgentActions refStr={task.ref} title={task.title} />
              <RecordActivityPanel refStr={task.ref} />
            </div>
            {actionErr && <div className="px-4 pb-2"><Alert variant="error">{(actionErr as Error).message}</Alert></div>}
            <Separator />
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => cancelTask.mutate()}>
                {cancelled ? "Reopen task" : "Cancel task"}
              </Button>
              <ConfirmButton
                label="Delete"
                align="end"
                disabled={busy}
                question={subtasks.length > 0
                  ? `Move "${task.title}" and its ${subtasks.length} ${subtasks.length === 1 ? "subtask" : "subtasks"} to trash?`
                  : `Move "${task.title}" to trash? You can restore it for 30 days.`}
                onConfirm={() => deleteTask.mutate()}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
