import { lazy, Suspense, useEffect, useRef, useState, type ChangeEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { firstPlainLine } from "../lib/plain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { hrefOf } from "../genui/href";
import { ArrowLeft, Bot, CalendarDays, FileText, FolderOpen, Inbox as InboxIcon, Link2, ListChecks, Pencil, RotateCcw, Trash2, Upload, X } from "lucide-react";
import { NOTE_BODY_LIMIT, type LinkedRecord, type Note, type Task } from "@dayline/contracts";
import {
  Alert, Button, EmptyState, Field, Input, MenuItem, MenuLabel, MorphPopover, SectionTitle, Separator, Textarea,
  buttonVariants, chipClass, cn, listCardClass,
} from "@dayline/ui";
import { api, ApiError } from "../lib/api";
import { newKey } from "../lib/key";
import { trashedToast } from "../lib/created";
import { confirmDiscard, setDraft } from "../lib/drafts";
import { relative, whenText } from "../lib/time";
import { useSession } from "../lib/session";
import { useModules } from "../lib/modules";
import { contextOf, linkedOf, recordOf } from "../lib/context";
import { TaskRow } from "../components/TaskRow";
import { ConfirmButton } from "../components/ConfirmButton";
import { SectionedMarkdown } from "../genui/Body";
import { AgentRunLine } from "../components/AgentState";
import { NewMenu } from "../components/NewMenu";
import { LinkPicker, kindMeta } from "../components/LinkPicker";
import { RecordActivityPanel, RecordAgentActions } from "../components/RecordAssist";

interface ImportCandidate { name: string; title: string; body: string; size: number; key: string }
interface ImportPreview { items: ImportCandidate[]; oversized: string[] }

function titleFromMarkdown(text: string, filename: string): string {
  const clean = text.replace(/^\uFEFF/, "");
  for (const line of clean.split(/\r?\n/)) {
    const m = /^#\s+(.+?)\s*#*$/.exec(line.trim());
    if (m?.[1]) return m[1].trim().slice(0, 300);
  }
  const base = (filename.split(/[\\/]/).pop() ?? filename).replace(/\.md$/i, "").trim();
  return (base || "Untitled").slice(0, 300);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const folderInputAttrs = { webkitdirectory: "", directory: "" } as unknown as InputHTMLAttributes<HTMLInputElement>;

export function NotesScreen() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const search = useSearch({ from: "/notes" });
  const nav = useNavigate({ from: "/notes" });

  const [inTrash, setInTrash] = useState(false);
  // Trash swaps the editor (and its linked task cards) out without navigating, so it asks here (Codex review).
  const openTrash = () => { if (confirmDiscard()) setInTrash(true); };
  // A link that selects a note leaves Trash, so the note is in view (Codex QA Q5).
  useEffect(() => { if (search.note) setInTrash(false); }, [search.note]);
  const [importOpen, setImportOpen] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [importReport, setImportReport] = useState<string | null>(null);
  const filesRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);

  const q = useQuery({
    queryKey: ["notes", ws.id],
    enabled: !inTrash,
    queryFn: () => api.op(ws.id, "notes_list", { limit: 100 }),
  });
  const trashQ = useQuery({
    queryKey: ["notes", ws.id, "trash"],
    enabled: inTrash,
    queryFn: () => api.op(ws.id, "notes_list", { in_trash: true, limit: 100 }),
  });

  const onPickFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files ?? []);
    e.target.value = "";
    const mdFiles = list.filter((f) => /\.md$/i.test(f.name));
    const items: ImportCandidate[] = [];
    const oversized: string[] = [];
    for (const file of mdFiles) {
      const text = await file.text();
      if (text.length > NOTE_BODY_LIMIT) {
        oversized.push(file.webkitRelativePath || file.name);
        continue;
      }
      items.push({
        name: file.name,
        title: titleFromMarkdown(text, file.name),
        body: text,
        size: file.size,
        key: newKey(),
      });
    }
    setImportReport(null);
    importNotes.reset();
    setPreview({ items, oversized });
  };

  const importNotes = useMutation({
    mutationFn: async ({ items }: ImportPreview) => {
      const created: Note[] = [];
      for (const it of items) {
        const res = await api.op(ws.id, "notes_create", {
          title: it.title,
          body: it.body,
          idempotency_key: it.key,
        });
        created.push(res.note);
      }
      return created;
    },
    onSuccess: (created, { oversized }) => {
      setPreview(null);
      setImportOpen(false);
      const skipped = oversized.length ? ` Skipped ${oversized.length} over the size limit.` : "";
      setImportReport(`Imported ${created.length} ${created.length === 1 ? "note" : "notes"}.${skipped}`);
      qc.invalidateQueries({ queryKey: ["notes", ws.id] });
      if (created[0] && !search.note) void nav({ search: { note: created[0].id }, replace: true });
    },
  });

  const restore = useMutation({
    mutationFn: (n: Note) => api.op(ws.id, "notes_restore", { note_id: n.id, expected_version: n.version, idempotency_key: newKey() }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notes", ws.id] }),
  });

  const notes = q.data?.notes ?? [];
  const trashed = trashQ.data?.notes ?? [];
  // A note opened by link that isn't in the latest 100 is read by id (Codex QA Q5).
  const listedNote = notes.find((n) => n.id === search.note);
  const askedNote = useQuery({
    queryKey: ["notes", ws.id, "one", search.note],
    enabled: !!search.note && !listedNote && !!q.data,
    retry: false,
    queryFn: () => contextOf(ws.id, "notes:note", search.note!),
  });
  const selected = listedNote ?? recordOf(askedNote.data) ?? null;
  // A link to a note that's gone says so, as a project's or a deal's does (Haiku QA Lena).
  const missingNote = !!search.note && !listedNote && (askedNote.isError || (askedNote.isSuccess && !recordOf(askedNote.data)));

  return (
    <>
      <header className="page-head">
        <h1>{inTrash ? "Trash" : "Notes"}</h1>
        {!inTrash && (
          <div className="tools">
            <input ref={filesRef} type="file" accept=".md,text/markdown" multiple className="sr-only" aria-label="Choose Markdown files" onChange={(e) => void onPickFiles(e)} />
            <input ref={folderRef} type="file" multiple {...folderInputAttrs} className="sr-only" aria-label="Choose Markdown folder" onChange={(e) => void onPickFiles(e)} />
            <MorphPopover
              open={importOpen}
              onOpenChange={(o) => { setImportOpen(o); if (!o && !importNotes.isPending) setPreview(null); }}
              panelWidth={340}
              panelLabel="Import Markdown"
              panelId="notes-import-markdown"
              triggerProps={{ className: buttonVariants({ variant: "secondary", size: "sm", className: "gap-1.5 text-ink-muted" }) }}
              trigger={<><Upload size={14} aria-hidden />Import Markdown</>}
            >
              <MenuLabel>Import Markdown</MenuLabel>
              <MenuItem onClick={() => filesRef.current?.click()}>
                <span className="inline-flex items-center gap-2"><FileText size={15} aria-hidden />Choose .md files</span>
              </MenuItem>
              <MenuItem onClick={() => folderRef.current?.click()}>
                <span className="inline-flex items-center gap-2"><FolderOpen size={15} aria-hidden />Choose folder</span>
              </MenuItem>
              {preview !== null && (
                <>
                  <Separator className="my-1.5" />
                  <div className="flex flex-col gap-2 px-2.5 pb-2 pt-0.5">
                    {importNotes.error && <Alert variant="error">{(importNotes.error as Error).message}</Alert>}
                    {preview.oversized.length > 0 && (
                      <Alert variant="warn" className="max-h-28 overflow-y-auto [overflow-wrap:anywhere]">
                        Skipping {preview.oversized.join(", ")}. Split files longer than {NOTE_BODY_LIMIT.toLocaleString("en-US")} characters into smaller notes.
                      </Alert>
                    )}
                    {!preview.items.length && !preview.oversized.length && (
                      <p className="m-0 py-1 text-xs text-ink-faint">No .md files found in selection.</p>
                    )}
                    {preview.items.length > 0 && (
                      <>
                        <div className="text-xs font-semibold text-ink-muted">
                          Preview ({preview.items.length} {preview.items.length === 1 ? "file" : "files"})
                        </div>
                        <ul className="m-0 flex max-h-48 list-none flex-col gap-1 overflow-y-auto p-0" aria-label="Markdown import preview">
                          {preview.items.map((it) => (
                            <li key={it.key} className="flex items-center justify-between gap-2 rounded-[8px] bg-panel-sunk px-2 py-1.5 text-xs">
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-semibold text-ink">{it.title}</div>
                                <div className="truncate text-[11px] text-ink-faint">{it.name}</div>
                              </div>
                              <span className="shrink-0 tabular-nums text-ink-faint">{formatBytes(it.size)}</span>
                            </li>
                          ))}
                        </ul>
                        <div className="flex items-center justify-end gap-2 pt-1">
                          <Button size="sm" variant="ghost" disabled={importNotes.isPending} onClick={() => setPreview(null)}>
                            Clear
                          </Button>
                          <Button size="sm" variant="primary" data-variant="primary" disabled={importNotes.isPending} onClick={() => importNotes.mutate(preview)}>
                            {importNotes.isPending ? "Importing…" : `Import ${preview.items.length} ${preview.items.length === 1 ? "note" : "notes"}`}
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                </>
              )}
            </MorphPopover>
          </div>
        )}
        <div className="new"><NewMenu start="note" /></div>
      </header>
      <div className="page-body">
        {importReport && <Alert variant="note" className="mb-3.5">{importReport}</Alert>}
        {inTrash ? (
          <div className="flex flex-col gap-4">
            <button
              type="button"
              onClick={() => { restore.reset(); setInTrash(false); }}
              className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-muted transition-colors hover:text-ink"
            >
              <ArrowLeft size={16} aria-hidden />Back to notes
            </button>
            {(trashQ.error || restore.error) && <Alert variant="error">{((trashQ.error ?? restore.error) as Error).message}</Alert>}
            {trashQ.isSuccess && trashed.length === 0 ? (
              <EmptyState>Trash is empty.</EmptyState>
            ) : (
              <section aria-label="Deleted notes" className="flex flex-col gap-2">
                {trashed.map((n) => (
                  <div key={n.id} className="flex items-center justify-between gap-3 rounded-[12px] bg-panel px-3 py-2.5 hover:bg-panel-sunk">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-ink-muted line-through [overflow-wrap:anywhere]">{n.title}</div>
                      <div className="truncate text-[12.5px] text-ink-faint">
                        {n.deletedAt ? `Deleted ${relative(n.deletedAt)} · ` : ""}
                        {firstPlainLine(n.body, n.title) || "Empty"}
                      </div>
                    </div>
                    <Button size="sm" disabled={restore.isPending} onClick={() => restore.mutate(n)}>
                      <RotateCcw size={13} aria-hidden />Restore
                    </Button>
                  </div>
                ))}
              </section>
            )}
          </div>
        ) : (
          <>
            {q.error && <Alert variant="error" className="mb-3.5">{(q.error as Error).message}</Alert>}
            {q.isSuccess && notes.length === 0 ? (
              <div className="flex flex-col items-start gap-3">
                {missingNote ? <MissingNote id={search.note!} /> : <EmptyState>No notes yet.</EmptyState>}
                <button
                  type="button"
                  onClick={openTrash}
                  className="inline-flex items-center gap-1.5 rounded-[6px] px-3 py-1 text-[13px] font-medium text-ink-faint transition-colors hover:text-ink"
                >
                  <Trash2 size={14} aria-hidden />Trash
                </button>
              </div>
            ) : (
              <div className={"inbox" + (search.note ? "" : " no-detail")}>
                <div className={"list-col flex flex-col gap-2" + (search.note ? " has-detail" : "")}>
                  <div className="flex flex-col gap-2" role="list" aria-label="Notes">
                    {notes.map((n) => (
                      <div key={n.id} role="listitem">
                        <button aria-current={selected?.id === n.id || undefined} className={listCardClass({ selected: selected?.id === n.id, className: "grid-cols-[1fr_auto]" })} onClick={() => nav({ search: { note: n.id }, replace: true })}>
                          <span className="truncate font-semibold">{n.title}</span>
                          <span data-row-meta className="text-xs text-ink-faint">{relative(n.updatedAt)}</span>
                          <span data-row-meta className="col-span-2 truncate text-[12.5px] text-ink-faint">{firstPlainLine(n.body, n.title) || `Empty note · made ${new Date(n.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`}</span>
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={openTrash}
                      className="inline-flex items-center gap-1.5 rounded-[6px] px-2 py-1 text-[13px] font-medium text-ink-faint transition-colors hover:text-ink"
                    >
                      <Trash2 size={14} aria-hidden />Trash
                    </button>
                  </div>
                </div>
                <div className={"detail-wrap" + (search.note ? "" : " hidden-mobile")}>
                  {search.note && <button type="button" className="back-narrow mb-2 min-h-11 items-center gap-1.5 text-sm font-semibold text-ink-muted" onClick={() => nav({ search: { note: undefined }, replace: true })}><ArrowLeft size={16} aria-hidden />Notes</button>}
                  {selected && <NoteEditor key={selected.id} note={selected} onDeleted={() => void nav({ search: { note: undefined }, replace: true })} />}
                  {missingNote && <article className="detail"><MissingNote id={search.note!} /></article>}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}

// BlockNote and its CSS load only when a note opens (plan 2026-11-29: ~357 KB gzip, kept out of the entry chunk).
const BlockEditor = lazy(() => import("../components/BlockEditor"));

/** A link to a note that isn't live: in trash, with Restore, or gone (spec 2026-12-02 §1.10). */
function MissingNote({ id }: { id: string }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const trashQ = useQuery({ queryKey: ["notes", ws.id, "trash"], queryFn: () => api.op(ws.id, "notes_list", { in_trash: true, limit: 100 }) });
  const t = trashQ.data?.notes.find((n) => n.id === id);
  const restore = useMutation({
    mutationFn: () => api.op(ws.id, "notes_restore", { note_id: t!.id, expected_version: t!.version, idempotency_key: newKey() }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notes", ws.id] }),
  });
  if (trashQ.isLoading) return null;
  if (trashQ.error) return <Alert variant="error">Couldn't check the trash: {(trashQ.error as Error).message}</Alert>;
  if (!t) return <EmptyState>This note isn't here any more.</EmptyState>;
  return (
    <div className="flex flex-col gap-3">
      <EmptyState action={<Button size="sm" variant="secondary" disabled={restore.isPending} onClick={() => restore.mutate()}><RotateCcw size={14} aria-hidden />Restore</Button>}>{`"${t.title || "Untitled"}" is in trash.`}</EmptyState>
      {restore.error && <Alert variant="error">{(restore.error as Error).message}</Alert>}
    </div>
  );
}

function NoteEditor({ note, onDeleted }: { note: Note; onDeleted: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const { on } = useModules();
  const [title, setTitle] = useState(note.title);
  const [body, setBody] = useState(note.body);
  // A note opens straight into the block editor (plan 2026-11-29 D4) unless the editor would change what its
  // Markdown means (D5): then it opens to read, drawn as Markdown, with "Edit as text" for the source.
  const [mode, setMode] = useState<"rich" | "text">("rich");
  const [editing, setEditing] = useState(false);
  // A note the agent wrote opens to read, drawn in sections, with Edit one click away; the person's own open in the
  // editor as before (ADR-061).
  const byAgent = note.createdBy.startsWith("agent:");
  const [reading, setReading] = useState(byAgent);
  // Bumped when a newer clean version is taken, so the editor reloads it (and checks it again).
  const [loadKey, setLoadKey] = useState(0);
  // The version the local edits started from. Edits are compared with it and saved against it, so a
  // newer save by someone else (the agent, another tab) is a conflict, never silently overwritten.
  const [base, setBase] = useState<Note>(note);
  const dirty = title !== base.title || body !== base.body;
  useEffect(() => { setDraft(`note:${note.id}`, dirty); return () => setDraft(`note:${note.id}`, false); }, [dirty, note.id]);
  // Set once the note is in trash, so leaving it then is not "losing" anything (Codex review).
  const deleted = useRef(false);

  // What is typed now, so a finished save can tell whether more was typed while it ran (Codex audit 2026-11-29).
  const draft = useRef({ title, body });
  draft.current = { title, body };
  const save = useMutation({
    // A rename alone sends no body, so the stored Markdown stays byte for byte (D1).
    mutationFn: (sent: { title: string; body: string }) => api.op(ws.id, "notes_update", { note_id: note.id, expected_version: base.version, title: sent.title.trim() || "Untitled", ...(sent.body !== base.body ? { body: sent.body } : {}), idempotency_key: newKey() }),
    // The saved note is the new baseline; a field typed in after the save started keeps its text and stays unsaved.
    onSuccess: (r, sent) => {
      setBase(r.note);
      setTitle((cur) => (cur === sent.title ? r.note.title : cur));
      setBody((cur) => (cur === sent.body ? r.note.body : cur));
      qc.invalidateQueries({ queryKey: ["notes", ws.id] });
    },
  });
  // A newer version arrived: take it when there are no local edits. Not while a save is on its way: its own
  // change event can arrive first and would replace an edit made since (an undo, say; Codex review 2026-11-29).
  useEffect(() => {
    if (save.isPending) return;
    if (note.version > base.version && !dirty) { setTitle(note.title); setBody(note.body); setBase(note); setMode("rich"); setEditing(false); setReading(byAgent); setLoadKey((k) => k + 1); }
  }, [note.version, dirty, save.isPending]);
  // Leaving the page (reload, close) with unsaved text asks first: saving is explicit (QA Vera, 2026-11-29).
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  // Leaving it inside the app (another note, a rail link, Back) asks too: these never fire beforeunload, and the
  // draft was lost silently (Haiku QA Sam). Staying on this note (its own URL updating) is not leaving.
  useBlocker({
    disabled: !dirty,
    enableBeforeUnload: false,
    shouldBlockFn: ({ next }) => {
      if (deleted.current) return false;
      if (next.pathname === "/notes" && (next.search as { note?: string }).note === note.id) return false;
      return !confirmDiscard();
    },
  });
  const saveNow = (close: boolean) => {
    const sent = { title, body };
    save.mutate(sent, { onSuccess: () => { if (close && draft.current.title === sent.title && draft.current.body === sent.body) setEditing(false); } });
  };

  const deleteNote = useMutation({
    mutationFn: () => api.op(ws.id, "notes_delete", { note_id: note.id, expected_version: base.version, idempotency_key: newKey() }),
    onSuccess: (res) => {
      deleted.current = true; qc.invalidateQueries({ queryKey: ["notes", ws.id] }); onDeleted();
      trashedToast(`"${res.note.title || "Untitled"}" moved to trash`, () => api.op(ws.id, "notes_restore", { note_id: res.note.id, expected_version: res.note.version, idempotency_key: newKey() }),
        () => qc.invalidateQueries({ queryKey: ["notes", ws.id] }));
    },
  });

  const router = useRouter();
  const ctxQ = useQuery({
    queryKey: ["notes", ws.id, "context", note.ref],
    queryFn: () => api.op(ws.id, "workspace_get_context", { ref: note.ref }),
  });

  const invalidateLinks = () => {
    qc.invalidateQueries({ queryKey: ["notes", ws.id, "context", note.ref] });
    qc.invalidateQueries({ queryKey: ["tasks", ws.id, "linked", note.ref] });
  };

  const removeLink = useMutation({
    mutationFn: (item: LinkedRecord) => api.op(
      ws.id,
      "workspace_unlink",
      item.direction === "out"
        ? { from: note.ref, to: item.ref, kind: item.kind }
        : { from: item.ref, to: note.ref, kind: item.kind },
    ),
    onSuccess: invalidateLinks,
  });

  const linked = useQuery({ queryKey: ["tasks", ws.id, "linked", note.ref], enabled: on("tasks"), queryFn: () => api.op(ws.id, "tasks_list", { linked_to: note.ref }) });
  const linkedItems = linkedOf(ctxQ.data);
  const linkedRefs = new Set(linkedItems.map((l) => l.ref));

  const conflict = save.error instanceof ApiError && save.error.code === "CONFLICT_STATE";
  const auxErr = deleteNote.error ?? removeLink.error;
  const linkChips = linkedItems.length > 0 && (
      <div className="flex flex-wrap items-center gap-1.5" aria-label="Linked items">
        {linkedItems.map((item) => {
          const m = kindMeta(item.ref);
          return (
            <span key={`${item.direction}:${item.kind}:${item.ref}`} className={cn(chipClass(), "h-7 max-w-full gap-1.5 pr-1 pl-2.5 text-[12.5px]")}>
              <span className="shrink-0 text-ink-faint">{m.icon}</span>
              {hrefOf(item.ref)
                ? <a href={hrefOf(item.ref)!} onClick={(e) => { e.preventDefault(); router.history.push(hrefOf(item.ref)!); }} className="truncate text-ink no-underline hover:underline">{item.title}</a>
                : <span className="truncate">{item.title}</span>}
              <button
                type="button"
                aria-label={`Unlink ${item.title}`}
                disabled={removeLink.isPending}
                onClick={() => removeLink.mutate(item)}
                className="relative grid size-5 shrink-0 place-items-center rounded-full text-ink-faint hover:bg-line hover:text-ink before:absolute before:-inset-2 before:content-['']"
              >
                <X size={12} aria-hidden />
              </button>
            </span>
          );
        })}
      </div>
    );
  const actions = (
    <div className="flex flex-wrap items-center gap-1.5">
      <LinkPicker from={note.ref} modules={["notes", "tasks", "inbox", "calendar", "crm", "projects", "finance"]} exclude={linkedRefs} panelId={`note-link-${note.id}`} onLinked={invalidateLinks} />
      {reading ? <Button size="sm" onClick={() => { setReading(false); setEditing(mode === "text"); }}><Pencil size={14} aria-hidden />Edit</Button>
        : mode === "text" && !editing && <Button size="sm" onClick={() => setEditing(true)}><Pencil size={14} aria-hidden />Edit as text</Button>}
      <ConfirmButton
        label="Delete"
        align="end"
        disabled={deleteNote.isPending}
        question={`Move "${base.title}" to trash? Linked tasks stay as they are, and you can restore the note for 30 days.`}
        onConfirm={() => deleteNote.mutate()}
      />
    </div>
  );
  const saveBar = (
    <div className="flex items-center gap-3">
      <Button variant="primary" data-variant="primary" disabled={!dirty || save.isPending}
        // In the editor a click on Save keeps the caret where it was, so typing carries on in the note (QA, 2026-11-29).
        onMouseDown={(e) => { if (mode === "rich") e.preventDefault(); }} onClick={() => saveNow(mode === "text")}>{save.isPending ? "Saving…" : "Save"}</Button>
      {!dirty && body.trim() && (byAgent ? <Button variant="ghost" onClick={() => { setEditing(false); setReading(true); }}>Done</Button>
        : mode === "text" && <Button variant="ghost" onClick={() => setEditing(false)}>Done</Button>)}
      <span className="text-xs text-ink-faint" aria-live="polite">{save.isPending ? "Saving…" : dirty ? "Unsaved changes" : `Saved ${relative(note.updatedAt)}`}</span>
    </div>
  );

  return (
    <article className="detail flex flex-col gap-4" aria-label={note.title}
      onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); if (dirty && !save.isPending) saveNow(false); } }}>
      {conflict && <Alert variant="warn">This note changed while you were editing (maybe your agent). Copy your text, then reopen the note to see the latest.</Alert>}
      {save.error && !conflict && <Alert variant="error">{(save.error as Error).message}</Alert>}
      {auxErr && <Alert variant="error">{(auxErr as Error).message}</Alert>}
      {reading ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1.5">
              <h2 className="m-0 text-[20px] font-bold tracking-[-0.02em] [overflow-wrap:anywhere]">{base.title}</h2>
              <span className="inline-flex flex-wrap items-center gap-1.5 text-[12.5px] text-ink-muted"><Bot size={14} aria-hidden className="text-ink-faint" />Written by your agent · {whenText(base.updatedAt, ws.timezone)}</span>
              <AgentRunLine refStr={note.ref} from="note" />
            </div>
            {actions}
          </div>
          {linkChips}
          <SectionedMarkdown text={base.body} title={base.title} />
        </>
      ) : mode === "rich" ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <label className="sr-only" htmlFor="note-title">Title</label>
            <input id="note-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} placeholder="Untitled"
              className="m-0 min-w-[min(14rem,100%)] flex-1 border-0 bg-transparent p-0 pl-9 max-md:pl-7 text-[20px] font-bold tracking-[-0.02em] text-ink outline-none placeholder:text-ink-faint focus-visible:underline focus-visible:decoration-ink focus-visible:decoration-2 focus-visible:underline-offset-[6px]" />
            {actions}
          </div>
          <Suspense fallback={<div className="min-h-64" aria-busy="true" aria-label="Loading the editor" />}>
            <BlockEditor key={`${note.id}:${loadKey}`} source={base.body} label={`Note: ${title.trim() || "Untitled"}`} onChange={setBody} onUnsupported={() => { setMode("text"); if (byAgent) setEditing(true); }} />
          </Suspense>
          <AgentRunLine refStr={note.ref} from="note" />
          {linkChips}
          {saveBar}
        </>
      ) : editing ? (
        <>
          <div className="flex justify-end">{actions}</div>
          <Field label="Title" htmlFor="note-title"><Input id="note-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} /></Field>
          <Field label="Note (Markdown)" htmlFor="note-body"><Textarea id="note-body" className="min-h-72" value={body} onChange={(e) => setBody(e.target.value)} /></Field>
          {linkChips}
          {saveBar}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <h2 className="m-0 min-w-0 flex-1 text-[20px] font-bold tracking-[-0.02em] [overflow-wrap:anywhere]">{base.title}</h2>
            {actions}
          </div>
          <p className="m-0 text-xs text-ink-faint">This note uses Markdown the editor can't keep exactly, so it opens as text.</p>
          <AgentRunLine refStr={note.ref} from="note" />
          <SectionedMarkdown text={base.body} title={base.title} />
          {linkChips}
          <span className="text-xs text-ink-faint">Saved {relative(note.updatedAt)}</span>
        </>
      )}
      {on("tasks") && (linked.data?.tasks.length ?? 0) > 0 && (
        <section aria-labelledby="linked-tasks" className="flex flex-col gap-2">
          <SectionTitle id="linked-tasks">Tasks from this note</SectionTitle>
          {linked.data!.tasks.map((t) => <TaskRow key={t.id} task={t} boxed />)}
        </section>
      )}
      <RecordAgentActions refStr={note.ref} title={base.title} />
      <RecordActivityPanel refStr={note.ref} />
    </article>
  );
}
