import { Suspense, lazy, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { Building2, FolderKanban, Handshake, ListChecks, MessageSquarePlus, NotebookPen, Plus, Receipt, UserRound, X } from "lucide-react";
import type { Note } from "@dayline/contracts";
import { Alert, Button, Field, Input, Morph, Textarea, cn, useMorphCard } from "@dayline/ui";
import { api } from "../lib/api";
import { newKey } from "../lib/key";
import { useModules } from "../lib/modules";
import { createdToast } from "../lib/created";
import { useSession } from "../lib/session";
import { TaskForm, type TaskValues } from "./TaskForm";
import { CompanyForm, DealForm, PersonForm } from "./CrmNewForms";
import { EMPTY_INVOICE, EMPTY_PROJECT, InvoiceDetailsStep, NameStep, ProjectDetailsStep, filledLines, milestoneTitles, useCompanies, type InvoiceDraft, type ProjectDraft } from "./StagedCreate";
import { createPlanTasks } from "../lib/plan-apply";
import { percentToFraction } from "../lib/invoice-math";

type Kind = "task" | "note" | "person" | "company" | "deal" | "project" | "invoice";
/** New project and New invoice have a second step: the same card, reshaped to the details (spec §5–§6). */
type View = "button" | "menu" | Kind | "project-details" | "invoice-details";

/** "+ New": the plus and the word, shared by the button and every card it grows into. */
const NewMark = ({ size = 15 }: { size?: number }) => (
  <><Morph.Match name="new-plus" className="inline-flex"><Plus size={size} aria-hidden /></Morph.Match><Morph.Match name="new-word">New</Morph.Match></>
);

/**
 * "+ New", top right of a page (founder's references, 2026-11-28: FluidKit's pill → card, morphlet's
 * trigger → card). One light surface: the button grows from where it is into a short menu, and the
 * choice reshapes the same card into its form. The "+ New" mark and the picked item's word are shared
 * pieces that fly into the next state's header; saving or closing folds it all back into the button.
 * The same on phones, where the card spans the width under the button. `start` skips the menu (a page
 * that only creates one kind of thing). Nothing is created until a form is submitted.
 *
 * With `start`, the pill names what the page makes ("+ New company"; founder, 2026-11-30: "+ New" should follow
 * the page), the noun is a shared piece too, and the form's heading sits where the pill was, in the pill's type,
 * so "+", "New" and the noun stay put while the card grows around them (spec 2026-11-30 §2).
 */
const BlockEditor = lazy(() => import("./BlockEditor"));

export function NewMenu({ start }: { start?: Kind }) {
  const { ws, openDrawer } = useSession();
  const { on } = useModules();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const id = useId();
  const [view, setView] = useState<View>("button");
  // Forms are remade after a save, so the next one starts empty; closing keeps what was typed (Fable review, finding 5).
  const [round, setRound] = useState(0);
  /** Runs once the card has folded back into the button (go to the new note, open the Assistant). */
  const after = useRef<(() => void) | null>(null);
  const done = (then?: () => void) => { after.current = then ?? null; setView("button"); };

  const task = useMutation({
    mutationFn: (v: TaskValues) => api.op(ws.id, "tasks_create", {
      title: v.title,
      notes: v.notes.trim() || undefined,
      due_at: v.dueAt ?? undefined,
      due_all_day: v.dueAllDay || undefined,
      reminder_at: v.reminderAt ?? undefined,
      priority: v.priority ?? undefined,
      tags: v.tags.length ? v.tags : undefined,
      assignee: v.assignee,
      planned_at: v.plannedAt ?? undefined,
      estimate_minutes: v.plannedAt ? v.estimateMinutes ?? undefined : undefined,
      recurrence: v.recurrence ?? undefined,
      waiting_on: v.waitingOn ?? undefined,
      idempotency_key: newKey(),
    }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["tasks", ws.id] }); setRound((n) => n + 1); done();
      createdToast(ws.id, "Task added", { kind: "task", id: r.task.id, version: r.task.version, forAgent: r.task.assignee === "agent" }, () => qc.invalidateQueries({ queryKey: ["tasks", ws.id] }));
    },
  });
  const [noteTitle, setNoteTitle] = useState("");
  const [noteBody, setNoteBody] = useState("");
  const note = useMutation({
    mutationFn: () => api.op(ws.id, "notes_create", { title: noteTitle.trim() || "Untitled", body: noteBody, idempotency_key: newKey() }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["notes", ws.id] }); setNoteTitle(""); setNoteBody(""); setRound((n) => n + 1); done(() => void navigate({ to: "/notes", search: { note: r.note.id } }));
      createdToast(ws.id, "Note added", { kind: "note", id: r.note.id, version: r.note.version }, () => { qc.invalidateQueries({ queryKey: ["notes", ws.id] }); void navigate({ to: "/notes", search: { note: undefined } }); });
    },
  });
  // New project: the name, then the details; one create with everything when the details are saved (Q2).
  const [project, setProject] = useState<ProjectDraft>(EMPTY_PROJECT);
  const companies = useCompanies();
  const projectKey = useRef(newKey());
  const createProject = useMutation({
    mutationFn: async () => {
      const client = companies.data?.find((c) => c.name.toLowerCase() === project.client.trim().toLowerCase());
      const r = await api.op(ws.id, "projects_create", {
        name: project.name.trim(), status: project.status,
        start_date: project.start || null, target_date: project.target || null, summary: project.summary.trim() || null,
        ...(project.copyFrom ? { copy_from: project.copyFrom } : { milestones: milestoneTitles(project.milestones) }),
        ...(client ? { client_ref: client.ref } : {}),
        idempotency_key: projectKey.current,
      });
      // A copied plan's tasks are created through Tasks, each with the key the copy gave it (spec 2026-12-01 §3.2).
      const tasks = r.tasks_to_create?.length ? await createPlanTasks(ws.id, r.project, r.tasks_to_create) : [];
      return { ...r, tasks };
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["projects", ws.id] }); setProject(EMPTY_PROJECT); setRound((n) => n + 1); projectKey.current = newKey();
      done(() => void navigate({ to: "/projects", search: { project: r.project.id } }));
      createdToast(ws.id, "Project created", { kind: "project", id: r.project.id, version: r.project.version, tasks: r.tasks }, () => { qc.invalidateQueries({ queryKey: ["projects", ws.id] }); qc.invalidateQueries({ queryKey: ["tasks", ws.id] }); void navigate({ to: "/projects", search: { project: undefined } }); });
    },
  });
  // New invoice: bill-to and currency, then due date, tax and lines; a draft is created only on the second step.
  const [invoice, setInvoice] = useState<InvoiceDraft>(EMPTY_INVOICE);
  // A new invoice starts on USD every time (founder: USD for everything, 2026-11-30); the person can type another.
  const inv = invoice;
  const createInvoice = useMutation({
    mutationFn: () => api.op(ws.id, "finance_invoice_create", {
      bill_to: inv.billTo.trim() || null, currency: inv.currency, due_date: inv.due || null, tax_rate: percentToFraction(inv.tax) ?? "0",
      lines: filledLines(inv.lines).map((l) => ({ description: l.description.trim(), quantity: l.quantity.trim() || "1", unit_price: l.unit_price.trim() })),
      idempotency_key: newKey(),
    }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["finance", ws.id] }); setInvoice(EMPTY_INVOICE); setRound((n) => n + 1);
      done(() => void navigate({ to: "/finance", search: { tab: "invoices", invoice: r.invoice.id } }));
      createdToast(ws.id, `Draft ${r.invoice.number} created`, { kind: "invoice", id: r.invoice.id, version: r.invoice.version }, () => { qc.invalidateQueries({ queryKey: ["finance", ws.id] }); void navigate({ to: "/finance", search: { tab: "invoices", invoice: undefined } }); });
    },
  });
  const busy = task.isPending || note.isPending || createProject.isPending || createInvoice.isPending;
  const card = useMorphCard<View>({
    rest: "button", value: view, dismissible: !busy,
    onValueChange: setView,
    onRest: (at) => { if (at === "button") { const then = after.current; after.current = null; then?.(); } },
  });
  // While a card is open the page behind it blurs, not the rail or the top bar (founder, 2026-11-30, from the "Today's
  // work" reference). Set as the card starts to grow and cleared as it starts to fold, so the blur moves with it.
  useEffect(() => {
    if (!card.open) return;
    const root = document.documentElement;
    root.dataset.newOpen = "";
    return () => { delete root.dataset.newOpen; };
  }, [card.open]);
  const open = () => {
    task.reset(); note.reset(); createProject.reset(); createInvoice.reset(); after.current = null;
    setView(start ?? "menu");
  };
  const hasNote = !!(noteTitle.trim() || noteBody.trim());
  const [plainNote, setPlainNote] = useState(false);
  // Loaded while the menu opens, so the card is the editor's size from its first frame.
  useEffect(() => { if (card.open) void import("./BlockEditor"); }, [card.open]);
  const items: { key: Kind | "ask"; icon: ReactNode; label: string; go: () => void }[] = [
    ...(on("tasks") ? [{ key: "task" as const, icon: <ListChecks size={16} aria-hidden />, label: "Task", go: () => setView("task") }] : []),
    ...(on("notes") ? [{ key: "note" as const, icon: <NotebookPen size={16} aria-hidden />, label: "Note", go: () => setView("note") }] : []),
    ...(on("crm") ? [
      { key: "person" as const, icon: <UserRound size={16} aria-hidden />, label: "Person", go: () => setView("person") },
      { key: "company" as const, icon: <Building2 size={16} aria-hidden />, label: "Company", go: () => setView("company") },
      { key: "deal" as const, icon: <Handshake size={16} aria-hidden />, label: "Deal", go: () => setView("deal") },
    ] : []),
    ...(on("projects") ? [{ key: "project" as const, icon: <FolderKanban size={16} aria-hidden />, label: "Project", go: () => setView("project") }] : []),
    ...(on("finance") ? [{ key: "invoice" as const, icon: <Receipt size={16} aria-hidden />, label: "Invoice", go: () => setView("invoice") }] : []),
    { key: "ask", icon: <MessageSquarePlus size={16} aria-hidden />, label: "Ask your agent", go: () => done(openDrawer) },
  ];
  // From the pill, the heading is the pill's own mark at the pill's size; from the menu, the larger card heading.
  const head = (key: Kind) => (
    <><NewMark size={start ? 15 : 16} /> <Morph.Match name={`item-${key}`}>{key}</Morph.Match></>
  );
  const cardClass = cn("dl-morph-card new-card new-card--form", start && "new-card--start");
  // The first step is a small card; the second is the same card at the form's width (spec §5: 320 → 420).
  const nameClass = cn("dl-morph-card new-card new-card--name", start && "new-card--start");

  return (
    <div className="dl-morph-scene new-scene">
      <button
        {...card.props("button")}
        type="button"
        className="dl-morph-pill new-pill"
        aria-haspopup="dialog"
        aria-expanded={card.open}
        aria-controls={card.open ? `${id}-${view}` : undefined}
        onClick={open}
      >
        <NewMark />
        {start && <> <Morph.Match name={`item-${start}`}>{start}</Morph.Match></>}
      </button>

      {!start && (
        <div {...card.props("menu")} id={`${id}-menu`} className="dl-morph-card new-card new-card--menu" role="dialog" aria-label="New">
          <div className="flex items-center justify-between gap-2 py-1 pl-3 pr-1">
            <div aria-hidden className="flex items-center gap-1.5 text-[15px] font-bold"><NewMark /></div>
            <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={() => done()}><X size={16} aria-hidden /></Button>
          </div>
          <div className="flex flex-col p-1.5 pt-0">
            {items.map((it, i) => (
              <button key={it.key} type="button" data-autofocus={i === 0 || undefined} onClick={it.go}
                className="flex h-[40px] items-center gap-2.5 rounded-[10px] px-2.5 text-left font-[550] text-ink transition-[background-color,scale] duration-150 ease-out hover:bg-panel-sunk active:scale-[0.98] max-md:h-11">
                {it.icon}<Morph.Match name={`item-${it.key}`}>{it.label}</Morph.Match>
              </button>
            ))}
          </div>
        </div>
      )}

      {(on("tasks") || start === "task") && (
        <div {...card.props("task")} id={`${id}-task`} className={cardClass} role="dialog" aria-label="New task">
          <TaskForm key={round} heading={head("task")} submitLabel="Add task" busy={task.isPending}
            error={task.error ? (task.error as Error).message : null}
            onSubmit={(v) => task.mutate(v)} onCancel={() => done()} />
        </div>
      )}

      {(on("notes") || start === "note") && (
        <div {...card.props("note")} id={`${id}-note`} className={cardClass} role="dialog" aria-label="New note">
          <form key={round} className="flex flex-col gap-3.5 p-4" onSubmit={(e) => { e.preventDefault(); if (hasNote) note.mutate(); }}>
            <div className="form-head -mb-1 flex items-center justify-between gap-2">
              <div aria-hidden className="flex items-center gap-1.5 text-[17px] font-bold tracking-[-0.015em]">{head("note")}</div>
              <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={() => done()} disabled={note.isPending}><X size={16} aria-hidden /></Button>
            </div>
            {note.error && <Alert variant="error">{(note.error as Error).message}</Alert>}
            <Field label="Title" htmlFor={`${id}-nt`}><Input id={`${id}-nt`} data-autofocus value={noteTitle} onChange={(e) => setNoteTitle(e.target.value)} maxLength={300} placeholder="Untitled" /></Field>
            {/* The same editor an open note uses, not a Markdown box (unslop review: two editors for one thing). */}
            <div className="flex flex-col gap-1.5">
              <span className="text-[13px] font-semibold text-ink-muted" id={`${id}-nb-label`}>Note</span>
              <div className="new-note-editor">
                {plainNote ? <Textarea aria-labelledby={`${id}-nb-label`} className="min-h-32" value={noteBody} onChange={(e) => setNoteBody(e.target.value)} />
                  : view === "note" ? <Suspense fallback={<div className="min-h-32" />}><BlockEditor key={round} source={noteBody} label="Note" onChange={setNoteBody} onUnsupported={() => setPlainNote(true)} /></Suspense>
                  : <div className="min-h-32" />}
              </div>
            </div>
            <div className="flex items-center gap-2 pt-1">
              <Button type="submit" variant="primary" data-variant="primary" disabled={note.isPending || !hasNote}>{note.isPending ? "Saving…" : "Add note"}</Button>
              <Button type="button" variant="ghost" onClick={() => done()} disabled={note.isPending}>Cancel</Button>
            </div>
          </form>
        </div>
      )}
      {(on("crm") || start === "person") && (
        <div {...card.props("person")} id={`${id}-person`} className={cardClass} role="dialog" aria-label="New person">
          <PersonForm key={round} heading={head("person")} onCreated={(href) => { setRound((n) => n + 1); done(() => router.history.push(href)); }} onCancel={() => done()} />
        </div>
      )}

      {(on("crm") || start === "company") && (
        <div {...card.props("company")} id={`${id}-company`} className={cardClass} role="dialog" aria-label="New company">
          <CompanyForm key={round} heading={head("company")} onCreated={(href) => { setRound((n) => n + 1); done(() => router.history.push(href)); }} onCancel={() => done()} />
        </div>
      )}

      {(on("crm") || start === "deal") && (
        <div {...card.props("deal")} id={`${id}-deal`} className={cardClass} role="dialog" aria-label="New deal">
          <DealForm key={round} heading={head("deal")} onCreated={(href) => { setRound((n) => n + 1); done(() => router.history.push(href)); }} onCancel={() => done()} />
        </div>
      )}

      {(on("projects") || start === "project") && (
        <>
          <div {...card.props("project")} id={`${id}-project`} className={nameClass} role="dialog" aria-label="New project">
            <NameStep key={round} heading={head("project")} label="Project name" value={project.name} onChange={(v) => setProject({ ...project, name: v })}
              canNext={!!project.name.trim()} onNext={() => setView("project-details")} onCancel={() => done()} />
          </div>
          <div {...card.props("project-details")} id={`${id}-project-details`} className={cardClass} role="dialog" aria-label="New project: details">
            <ProjectDetailsStep key={round} heading={head("project")} draft={project} set={setProject} busy={createProject.isPending}
              error={createProject.error ? (createProject.error as Error).message : null}
              onSave={() => createProject.mutate()} onBack={() => setView("project")} onCancel={() => done()} />
          </div>
        </>
      )}

      {(on("finance") || start === "invoice") && (
        <>
          <div {...card.props("invoice")} id={`${id}-invoice`} className={nameClass} role="dialog" aria-label="New invoice">
            <NameStep key={round} heading={head("invoice")} label="Bill to" placeholder="Who it's for (optional)" value={inv.billTo} onChange={(v) => setInvoice({ ...invoice, billTo: v })}
              extra={<Field label="Currency" htmlFor={`${id}-icur`}><Input id={`${id}-icur`} value={inv.currency} maxLength={3} onChange={(e) => setInvoice({ ...invoice, currency: e.target.value.toUpperCase() })} className="w-24" /></Field>}
              canNext={/^[A-Z]{3}$/.test(inv.currency)} onNext={() => setView("invoice-details")} onCancel={() => done()} />
          </div>
          <div {...card.props("invoice-details")} id={`${id}-invoice-details`} className={cardClass} role="dialog" aria-label="New invoice: details">
            <InvoiceDetailsStep key={round} heading={head("invoice")} draft={inv} set={setInvoice} busy={createInvoice.isPending}
              error={createInvoice.error ? (createInvoice.error as Error).message : null}
              onSave={() => createInvoice.mutate()} onBack={() => setView("invoice")} onCancel={() => done()} />
          </div>
        </>
      )}
    </div>
  );
}
