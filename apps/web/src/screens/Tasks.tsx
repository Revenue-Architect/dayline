import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeft, Bot, CalendarDays, Check, ChevronDown, Plus, RotateCcw, Trash2, X } from "lucide-react";
import type { Task } from "@dayline/contracts";
import { Alert, Badge, Button, EmptyState, Input, MenuItem, MenuLabel, MorphPopover, SectionTitle, Switch, buttonVariants, chipClass, cn } from "@dayline/ui";
import { api } from "../lib/api";
import { createdToast } from "../lib/created";
import { useSession } from "../lib/session";
import { contextOf, recordOf } from "../lib/context";
import { TaskRow } from "../components/TaskRow";
import { newKey } from "../lib/key";
import { relative } from "../lib/time";
import { parseQuickAdd, quickAddChip, quickAddFields, type QuickAdd } from "../lib/quick-add";
import { NewMenu } from "../components/NewMenu";
import { confirmDiscard } from "../lib/drafts";

export function TasksScreen() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const search = useSearch({ from: "/tasks" });
  const nav = useNavigate({ from: "/tasks" });
  // The search as it is now, for a card that closes after a link moved ?task= to another task.
  const searchRef = useRef(search);
  searchRef.current = search;

  const [priority, setPriority] = useState<1 | 2 | 3 | null>(null);
  const [tag, setTag] = useState<string | null>(null);
  const [showCancelled, setShowCancelled] = useState(false);
  const [inTrash, setInTrash] = useState(false);
  // A link that selects a task leaves Trash, so the task is in view (Codex QA Q5).
  useEffect(() => { if (search.task) setInTrash(false); }, [search.task]);
  const [priOpen, setPriOpen] = useState(false);
  const [tagOpen, setTagOpen] = useState(false);

  // Opening a task selects it, which tells the Assistant which one "this task" is.
  // Each arrival at a task by link (?task= set by navigation, not by clicking its row) opens its card once; the
  // row consumes it, so a later remount or re-render never reopens it (Codex review, 2026-11-29).
  // An arrival is a navigation: each history entry has its own key, so picking the same task again opens it again.
  // A row click marks itself and isn't an arrival; leaving the task (no ?task=) drops a pending one (Codex review).
  const entry = useLocation({ select: (l) => (l.state as { __TSR_key?: string }).__TSR_key ?? "" });
  const clicked = useRef<string | null>(null);
  const [linked, setLinked] = useState<string | null>(null);
  useEffect(() => {
    const byClick = clicked.current;
    if (!search.task) { clicked.current = null; setLinked(null); return; }
    if (byClick === search.task) { clicked.current = null; return; }
    // A click's own navigation not here yet (the entry can change a render before the search does): the task still in
    // the URL is not an arrival. Taking it for one scrolled the card folding away into view mid-flight (frame trace).
    if (byClick) return;
    setInTrash(false);
    setLinked(search.task);
  }, [search.task, entry]);
  const row = (t: Task) => <TaskRow key={t.id} task={t} selected={search.task === t.id}
    onSelect={() => { if (search.task === t.id) return; clicked.current = t.id; void nav({ search: { task: t.id }, replace: true }); }}
    openNow={linked === t.id && search.task === t.id} onOpenedByLink={() => setLinked(null)}
    // ?task= names the open card and nothing else: closing it drops it, so a reload or shared link doesn't reopen a
    // card the owner closed (unslop follow-up, 2026-11-30). A link to another task has already put that one's id there.
    onClosed={() => { if (searchRef.current.task === t.id) void nav({ search: (s) => ({ ...s, task: undefined }), replace: true }); }} />;

  const q = useQuery({
    queryKey: ["tasks", ws.id, { tag, priority, showCancelled }],
    enabled: !inTrash,
    queryFn: () => api.op(ws.id, "tasks_list", {
      tag: tag ?? undefined,
      priority: priority ?? undefined,
      include_cancelled: showCancelled || undefined,
      limit: 100,
    }),
  });

  const trashQ = useQuery({
    queryKey: ["tasks", ws.id, "trash"],
    enabled: inTrash,
    queryFn: () => api.op(ws.id, "tasks_list", { in_trash: true, limit: 100 }),
  });

  // Remember tags seen in this workspace so filtering by one tag still lets you switch to another.
  const seenTags = useRef(new Set<string>());
  const availableTags = useMemo(() => {
    for (const t of q.data?.tasks ?? []) {
      for (const tg of t.tags ?? []) seenTags.current.add(tg);
    }
    if (tag) seenTags.current.add(tag);
    return [...seenTags.current].sort((a, b) => a.localeCompare(b));
  }, [q.data?.tasks, tag]);

  const [title, setTitle] = useState("");
  // Give the task to the agent: it becomes the agent's to do, and wakes it when wake is on for Tasks (ADR-038).
  const [forAgent, setForAgent] = useState(false);
  // A date in the title ("Call Sam tomorrow 3pm") shows as a chip before it is added, and can be kept as text
  // instead; that holds for that phrase, so typing a different date shows it again (plan 2026-11-29 D9; QA).
  const [keptText, setKeptText] = useState<string | null>(null);
  const parsed = parseQuickAdd(title, ws.timezone, Date.now(), keptText);
  const add = useMutation({
    mutationFn: (v: { title: string; q: QuickAdd | null }) => api.op(ws.id, "tasks_create", {
      ...(v.q ? quickAddFields(v.q) : { title: v.title }),
      assignee: forAgent ? "agent" : "person", idempotency_key: newKey(),
    }),
    onSuccess: (r, submitted) => {
      // The input stays editable while the first task is saving.
      if (title.trim() === submitted.title) { setTitle(""); setKeptText(null); }
      qc.invalidateQueries({ queryKey: ["tasks", ws.id] });
      createdToast(ws.id, "Task added", { kind: "task", id: r.task.id, version: r.task.version, forAgent: r.task.assignee === "agent" }, () => qc.invalidateQueries({ queryKey: ["tasks", ws.id] }));
    },
  });

  const restore = useMutation({
    mutationFn: (t: Task) => api.op(ws.id, "tasks_restore", { task_id: t.id, expected_version: t.version, idempotency_key: newKey() }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tasks", ws.id] }),
  });

  const tasks = q.data?.tasks ?? [];
  const open = tasks.filter((t) => t.status === "open");
  const done = tasks.filter((t) => t.status === "done").slice(0, 20);
  const cancelled = showCancelled ? tasks.filter((t) => t.status === "cancelled") : [];
  const trashed = trashQ.data?.tasks ?? [];
  const filtered = tag !== null || priority !== null;
  // A task opened by link that the list doesn't show (cancelled, filtered out, a subtask) is read by id and
  // shown above the list, so the link lands on it (Codex QA Q5).
  const shownIds = new Set([...open, ...done, ...cancelled].map((t) => t.id));
  const askedTask = useQuery({
    queryKey: ["tasks", ws.id, "one", search.task],
    enabled: !!search.task && !inTrash && !!q.data && !shownIds.has(search.task),
    retry: false,
    queryFn: () => contextOf(ws.id, "tasks:task", search.task!),
  });
  const linkedTask = search.task && !shownIds.has(search.task) ? recordOf(askedTask.data) ?? null : null;
  // A link to a task that's gone says so, as a project's or a deal's does (Haiku QA Lena). Only for a link that
  // arrived: a task deleted from its own open card leaves ?task= behind and isn't "gone" news (Fable review).
  const missingTask = !!search.task && linked === search.task && !shownIds.has(search.task) && (askedTask.isError || (askedTask.isSuccess && !recordOf(askedTask.data)));

  const priLabel = priority ? `Priority: P${priority}` : "All priorities";
  const tagLabel = tag ? `Tag: ${tag}` : "All tags";

  return (
    <>
      <header className="page-head">
        <h1>{inTrash ? "Trash" : "Tasks"}</h1>
        <div className="new"><NewMenu start="task" /></div>
      </header>
      <div className="page-body">
        <div className="flex flex-col gap-5">
          {inTrash ? (
            <>
              <button
                type="button"
                onClick={() => { restore.reset(); setInTrash(false); }}
                className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-muted transition-colors hover:text-ink"
              >
                <ArrowLeft size={16} aria-hidden />Back to tasks
              </button>
              {(trashQ.error || restore.error) && <Alert variant="error">{((trashQ.error ?? restore.error) as Error).message}</Alert>}
              {trashQ.isSuccess && trashed.length === 0 ? (
                <EmptyState>Trash is empty.</EmptyState>
              ) : (
                <section aria-label="Deleted tasks" className="flex flex-col gap-2">
                  {trashed.map((t) => (
                    <div key={t.id} className="flex items-center justify-between gap-3 rounded-[12px] bg-panel px-3 py-2.5 hover:bg-panel-sunk">
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-ink-muted line-through [overflow-wrap:anywhere]">{t.title}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-ink-faint">
                          {t.deletedAt && <span>Deleted {relative(t.deletedAt)}</span>}
                          {t.parentId && <Badge variant="neutral">Subtask</Badge>}
                          {t.priority && <Badge variant={t.priority === 1 ? "brand" : t.priority === 2 ? "warn" : "neutral"}>P{t.priority}</Badge>}
                          {(t.tags ?? []).map((tg) => <Badge key={tg} variant="neutral" className="font-normal">{tg}</Badge>)}
                        </div>
                      </div>
                      <Button size="sm" disabled={restore.isPending} onClick={() => restore.mutate(t)}>
                        <RotateCcw size={13} aria-hidden />Restore
                      </Button>
                    </div>
                  ))}
                </section>
              )}
            </>
          ) : (
            <>
              <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const t = title.trim(); if (t) add.mutate({ title: t, q: parsed }); }}>
                <label className="sr-only" htmlFor="new-task">New task</label>
                <Input id="new-task" placeholder="Add a task" value={title} onChange={(e) => { setTitle(e.target.value); if (!e.target.value.trim()) setKeptText(null); }} maxLength={300} aria-describedby={parsed ? "new-task-due" : undefined} />
                <Button type="submit" variant="primary" disabled={!title.trim() || add.isPending}>{forAgent ? <><Bot size={15} aria-hidden />Give to agent</> : <><Plus size={15} aria-hidden />Add</>}</Button>
              </form>
              {parsed && (
                <div className="-mt-2 flex">
                  <span id="new-task-due" className={cn(chipClass(), "gap-1.5 pr-1")}>
                    <CalendarDays size={13} aria-hidden />{quickAddChip(parsed, ws.timezone)}
                    <button type="button" aria-label={`Keep "${parsed.match.text}" in the title`} onClick={() => setKeptText(parsed.match.text)}
                      className="relative grid size-4 place-items-center rounded-full text-ink-faint hover:bg-line hover:text-ink before:absolute before:-inset-2 before:content-['']">
                      <X size={11} aria-hidden />
                    </button>
                  </span>
                </div>
              )}
              <label className="-mt-3 flex items-center gap-2 text-sm text-ink-muted">
                <Switch checked={forAgent} onCheckedChange={setForAgent} aria-label="Give new tasks to my agent" />
                Give it to my agent
              </label>

              <div className="flex flex-wrap items-center gap-2.5" role="group" aria-label="Task filters">
                <MorphPopover
                  open={priOpen}
                  onOpenChange={setPriOpen}
                  panelWidth={190}
                  panelLabel="Filter by priority"
                  panelId="tasks-priority-filter"
                  triggerProps={{
                    className: buttonVariants({
                      variant: "secondary",
                      size: "sm",
                      className: cn("dl-hit gap-1.5", priority !== null ? "border-ink text-ink" : "text-ink-muted"),
                    }),
                    "aria-label": priority !== null ? `Filter by priority: P${priority}` : "Filter by priority",
                  }}
                  trigger={<>{priLabel}<ChevronDown size={14} aria-hidden className="-mr-0.5 text-ink-faint" /></>}
                >
                  <MenuLabel>Priority</MenuLabel>
                  <MenuItem aria-current={priority === null || undefined} hint={priority === null ? <Check size={14} aria-hidden /> : undefined} onClick={() => { if (priority === null || confirmDiscard()) setPriority(null); setPriOpen(false); }}>
                    All priorities
                  </MenuItem>
                  {([1, 2, 3] as const).map((p) => (
                    <MenuItem key={p} aria-current={priority === p || undefined} hint={priority === p ? <Check size={14} aria-hidden /> : undefined} onClick={() => { if (priority === p || confirmDiscard()) setPriority(p); setPriOpen(false); }}>
                      P{p} <span className="text-ink-muted">· {p === 1 ? "most urgent" : p === 2 ? "soon" : "when there's time"}</span>
                    </MenuItem>
                  ))}
                </MorphPopover>

                <MorphPopover
                  open={tagOpen}
                  onOpenChange={setTagOpen}
                  panelWidth={210}
                  panelLabel="Filter by tag"
                  panelId="tasks-tag-filter"
                  triggerProps={{
                    className: buttonVariants({
                      variant: "secondary",
                      size: "sm",
                      className: cn("dl-hit gap-1.5", tag !== null ? "border-ink text-ink" : "text-ink-muted"),
                    }),
                    "aria-label": tag !== null ? `Filter by tag: ${tag}` : "Filter by tag",
                  }}
                  trigger={<>{tagLabel}<ChevronDown size={14} aria-hidden className="-mr-0.5 text-ink-faint" /></>}
                >
                  <MenuLabel>Tag</MenuLabel>
                  <MenuItem aria-current={tag === null || undefined} hint={tag === null ? <Check size={14} aria-hidden /> : undefined} onClick={() => { if (tag === null || confirmDiscard()) setTag(null); setTagOpen(false); }}>
                    All tags
                  </MenuItem>
                  {availableTags.map((tg) => (
                    <MenuItem key={tg} aria-current={tag === tg || undefined} hint={tag === tg ? <Check size={14} aria-hidden /> : undefined} onClick={() => { if (tag === tg || confirmDiscard()) setTag(tg); setTagOpen(false); }}>
                      {tg}
                    </MenuItem>
                  ))}
                </MorphPopover>

                <label className="ml-1 inline-flex items-center gap-2 text-[13px] text-ink-muted">
                  <Switch checked={showCancelled} onCheckedChange={(v) => { if (confirmDiscard()) setShowCancelled(v); }} aria-label="Show cancelled" />
                  Show cancelled
                </label>
              </div>

              {(q.error || add.error) && <Alert variant="error">{((q.error ?? add.error) as Error).message}</Alert>}
              {linkedTask && <section aria-label="Opened task" className="flex flex-col gap-2">{row(linkedTask)}</section>}
              {missingTask && <EmptyState>This task isn't here any more. It may be in trash.</EmptyState>}
              {q.isSuccess && open.length === 0 ? (
                filtered ? (
                  <EmptyState>No matching open tasks.</EmptyState>
                ) : (
                  <EmptyState>No open tasks.</EmptyState>
                )
              ) : (
                <section aria-label="Open tasks" className="flex flex-col gap-2">{open.map(row)}</section>
              )}
              {done.length > 0 && (
                <section aria-labelledby="done-tasks" className="flex flex-col gap-2">
                  <SectionTitle id="done-tasks">Done</SectionTitle>
                  {done.map(row)}
                </section>
              )}
              {cancelled.length > 0 && (
                <section aria-labelledby="cancelled-tasks" className="flex flex-col gap-2">
                  <SectionTitle id="cancelled-tasks">Cancelled</SectionTitle>
                  {cancelled.map(row)}
                </section>
              )}
              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => { if (confirmDiscard()) setInTrash(true); }}
                  className="inline-flex items-center gap-1.5 rounded-[6px] px-1 py-1 text-[13px] font-medium text-ink-faint transition-colors hover:text-ink"
                >
                  <Trash2 size={14} aria-hidden />Trash
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
