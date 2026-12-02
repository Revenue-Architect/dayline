import { useId, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Plus, X } from "lucide-react";
import { DEFAULT_CURRENCY, type ProjectStatus } from "@dayline/contracts";
import { Alert, Button, Field, Input, SegmentedTabs, Textarea, cn } from "@dayline/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { useModules } from "../lib/modules";
import { centsText, lineCents, percentToFraction } from "../lib/invoice-math";
import { money } from "./Widgets";

/**
 * New project and New invoice as one card in two steps (founder, 2026-11-30; spec §5–§6; ADR-050): a small card for
 * the name, then the same card reshaped to the details. Nothing is created until the details are saved (Q2), so
 * closing at either step leaves nothing behind. The heading is the pill's own line at the pill's place (§2).
 */
function StageHead({ heading, onClose, busy }: { heading: ReactNode; onClose: () => void; busy?: boolean }) {
  return (
    <div className="form-head -mb-1 flex items-center justify-between gap-2">
      <div aria-hidden className="flex items-center gap-1.5 text-[17px] font-bold tracking-[-0.015em]">{heading}</div>
      <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={onClose} disabled={busy}><X size={16} aria-hidden /></Button>
    </div>
  );
}

/** Step 1 for both: one field and Next. */
export function NameStep({ heading, label, value, onChange, placeholder, extra, canNext, onNext, onCancel }: {
  heading: ReactNode; label: string; value: string; onChange: (v: string) => void; placeholder?: string;
  extra?: ReactNode; canNext: boolean; onNext: () => void; onCancel: () => void;
}) {
  const id = useId();
  return (
    <form className="flex flex-col gap-3.5 p-4" onSubmit={(e) => { e.preventDefault(); if (canNext) onNext(); }}>
      <StageHead heading={heading} onClose={onCancel} />
      <Field label={label} htmlFor={`${id}-n`}><Input id={`${id}-n`} data-autofocus value={value} onChange={(e) => onChange(e.target.value)} maxLength={200} placeholder={placeholder} /></Field>
      {extra}
      <div className="flex items-center gap-2 pt-0.5">
        <Button type="submit" variant="primary" disabled={!canNext}>Next</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

/** `copyFrom`: a finished project whose plan this one starts from (P4); `client`: the company's name, matched to a CRM company. */
export interface ProjectDraft { name: string; status: ProjectStatus; start: string; target: string; summary: string; milestones: string; copyFrom: string; client: string }
export const EMPTY_PROJECT: ProjectDraft = { name: "", status: "active", start: "", target: "", summary: "", milestones: "", copyFrom: "", client: "" };
const STATUSES = [{ value: "planned", label: "Planned" }, { value: "active", label: "Active" }, { value: "on_hold", label: "On hold" }] as const;

/** Up to three finished projects to start from, newest first (spec 2026-12-01 §3.2, "Start from"). */
function usePastProjects() {
  const { ws } = useSession();
  const { on } = useModules();
  return useQuery({ queryKey: ["projects", ws.id, "list", "done-3"], enabled: on("projects"), queryFn: async () => (await api.op(ws.id, "projects_list", { status: "done", limit: 3 })).items, staleTime: 60_000 });
}
/** The CRM companies a client name is matched against. */
export function useCompanies() {
  const { ws } = useSession();
  const { on } = useModules();
  return useQuery({ queryKey: ["crm", ws.id, "list", "company", "client-names"], enabled: on("crm"), queryFn: async () => { const r = await api.op(ws.id, "crm_list", { kind: "company", limit: 100 }); return r.kind === "company" ? r.items : []; }, staleTime: 30_000 });
}

/** Step 2 of New project: everything `projects_create` takes, all optional but the name. */
export function ProjectDetailsStep({ heading, draft, set, busy, error, onSave, onBack, onCancel }: {
  heading: ReactNode; draft: ProjectDraft; set: (d: ProjectDraft) => void; busy: boolean; error: string | null;
  onSave: () => void; onBack: () => void; onCancel: () => void;
}) {
  const id = useId();
  const past = usePastProjects().data ?? [];
  const companies = useCompanies();
  const clientMissing = !!draft.client.trim() && !!companies.data && !companies.data.some((c) => c.name.toLowerCase() === draft.client.trim().toLowerCase());
  const datesOk = !draft.start || !draft.target || draft.start <= draft.target;
  return (
    <form className="flex flex-col gap-3.5 p-4" onSubmit={(e) => { e.preventDefault(); if (draft.name.trim() && datesOk && !clientMissing && !busy) onSave(); }}>
      <StageHead heading={heading} onClose={onCancel} busy={busy} />
      {error && <Alert variant="error">{error}</Alert>}
      <Field label="Project name" htmlFor={`${id}-n`}><Input id={`${id}-n`} value={draft.name} onChange={(e) => set({ ...draft, name: e.target.value })} maxLength={200} required /></Field>
      <div className="flex flex-col gap-1.5">
        <span className="text-[12.5px] font-semibold text-ink-muted">Status</span>
        <SegmentedTabs label="Status" idPrefix={`${id}-st`} value={draft.status as "planned" | "active" | "on_hold"} items={STATUSES} onChange={(v) => set({ ...draft, status: v })} className="self-start" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Start" htmlFor={`${id}-s`}><Input id={`${id}-s`} type="date" value={draft.start} onChange={(e) => set({ ...draft, start: e.target.value })} /></Field>
        <Field label="Target" htmlFor={`${id}-t`}><Input id={`${id}-t`} type="date" value={draft.target} onChange={(e) => set({ ...draft, target: e.target.value })} /></Field>
      </div>
      {!datesOk && <span className="-mt-2 text-[12.5px] text-danger-ink">The target comes after the start.</span>}
      {companies.data && (
        <>
          <Field label="Client" htmlFor={`${id}-cl`}><Input id={`${id}-cl`} list={`${id}-cll`} value={draft.client} placeholder="A company in your CRM" onChange={(e) => set({ ...draft, client: e.target.value })} maxLength={200} /></Field>
          <datalist id={`${id}-cll`}>{companies.data.map((c) => <option key={c.id} value={c.name} />)}</datalist>
          {clientMissing && <span className="-mt-2 text-[12.5px] text-danger-ink">No company by that name in your CRM. Pick one from the list, or clear it.</span>}
        </>
      )}
      {/* Start from a finished project's plan (P4): its phases moved to this start date, and its tasks. */}
      {past.length > 0 && (
        <div className="flex flex-col gap-1.5" role="group" aria-label="Start from">
          <span className="text-[12.5px] font-semibold text-ink-muted">Start from</span>
          <div className="flex flex-wrap gap-1.5">
            {[{ id: "", name: "Empty" }, ...past].map((p) => (
              <button key={p.id || "empty"} type="button" aria-pressed={draft.copyFrom === p.id} onClick={() => set({ ...draft, copyFrom: p.id })}
                className={cn("inline-flex h-8 max-w-full items-center truncate rounded-full px-3 text-[13px] font-semibold", draft.copyFrom === p.id ? "bg-ink text-on-primary" : "bg-panel-sunk text-ink-muted hover:text-ink")}>
                {p.name}
              </button>
            ))}
          </div>
        </div>
      )}
      <Field label="Summary" htmlFor={`${id}-sum`}><Textarea id={`${id}-sum`} className="min-h-16" value={draft.summary} onChange={(e) => set({ ...draft, summary: e.target.value })} maxLength={20_000} /></Field>
      {!draft.copyFrom && <Field label="First phases, one per line" htmlFor={`${id}-m`}><Textarea id={`${id}-m`} className="min-h-16" value={draft.milestones} onChange={(e) => set({ ...draft, milestones: e.target.value })} placeholder={"Discovery\nDesign\nBuild"} /></Field>}
      <div className="flex items-center gap-2 pt-0.5">
        <Button type="submit" variant="primary" disabled={busy || !draft.name.trim() || !datesOk || clientMissing}>{busy ? "Creating…" : "Create project"}</Button>
        <Button type="button" variant="ghost" onClick={onBack} disabled={busy}><ArrowLeft size={14} aria-hidden />Back</Button>
      </div>
    </form>
  );
}
export const milestoneTitles = (text: string) => text.split("\n").map((t) => t.trim()).filter(Boolean).slice(0, 30).map((t) => ({ title: t.slice(0, 200) }));

export interface InvoiceLineDraft { description: string; quantity: string; unit_price: string }
export interface InvoiceDraft { billTo: string; currency: string; due: string; tax: string; lines: InvoiceLineDraft[] }
export const EMPTY_INVOICE: InvoiceDraft = { billTo: "", currency: DEFAULT_CURRENCY, due: "", tax: "", lines: [{ description: "", quantity: "1", unit_price: "" }] };
const QTY = /^\d{1,10}(\.\d{1,2})?$/, PRICE = /^\d{1,12}(\.\d{1,2})?$/;
/** Lines with anything typed in them; a half-filled one blocks Create so nothing is dropped silently. */
export const filledLines = (lines: InvoiceLineDraft[]) => lines.filter((l) => l.description.trim() || l.unit_price.trim());
const lineOk = (l: InvoiceLineDraft) => !!l.description.trim() && QTY.test(l.quantity.trim()) && PRICE.test(l.unit_price.trim());

/** Step 2 of New invoice: due date, tax and lines with a running subtotal, in exact cents. */
export function InvoiceDetailsStep({ heading, draft, set, busy, error, onSave, onBack, onCancel }: {
  heading: ReactNode; draft: InvoiceDraft; set: (d: InvoiceDraft) => void; busy: boolean; error: string | null;
  onSave: () => void; onBack: () => void; onCancel: () => void;
}) {
  const id = useId();
  const filled = filledLines(draft.lines);
  const linesOk = filled.every(lineOk);
  const taxOk = percentToFraction(draft.tax) !== null;
  const subtotal = filled.filter(lineOk).reduce((s, l) => s + lineCents(l.quantity, l.unit_price), 0n);
  const setLine = (i: number, l: Partial<InvoiceLineDraft>) => set({ ...draft, lines: draft.lines.map((x, j) => (j === i ? { ...x, ...l } : x)) });
  return (
    <form className="flex flex-col gap-3.5 p-4" onSubmit={(e) => { e.preventDefault(); if (linesOk && taxOk && !busy) onSave(); }}>
      <StageHead heading={heading} onClose={onCancel} busy={busy} />
      {error && <Alert variant="error">{error}</Alert>}
      <div className="grid grid-cols-[1fr_88px] gap-3">
        <Field label="Bill to" htmlFor={`${id}-b`}><Input id={`${id}-b`} value={draft.billTo} onChange={(e) => set({ ...draft, billTo: e.target.value })} maxLength={500} /></Field>
        <Field label="Currency" htmlFor={`${id}-c`}><Input id={`${id}-c`} value={draft.currency} maxLength={3} onChange={(e) => set({ ...draft, currency: e.target.value.toUpperCase() })} /></Field>
        <Field label="Due" htmlFor={`${id}-d`}><Input id={`${id}-d`} type="date" value={draft.due} onChange={(e) => set({ ...draft, due: e.target.value })} /></Field>
        <Field label="Tax %" htmlFor={`${id}-tx`}><Input id={`${id}-tx`} inputMode="decimal" placeholder="0" value={draft.tax} onChange={(e) => set({ ...draft, tax: e.target.value })} aria-invalid={!taxOk || undefined} /></Field>
      </div>
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-1.5 text-[12.5px] font-semibold text-ink-muted">Lines</legend>
        {draft.lines.map((l, i) => (
          <div key={i} className="grid grid-cols-[1fr_56px_92px_32px] items-center gap-1.5">
            <Input aria-label={`Line ${i + 1} description`} placeholder="Description" value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} maxLength={500} className="h-9" />
            <Input aria-label={`Line ${i + 1} quantity`} inputMode="decimal" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} className="h-9" />
            <Input aria-label={`Line ${i + 1} price`} inputMode="decimal" placeholder="Price" value={l.unit_price} onChange={(e) => setLine(i, { unit_price: e.target.value })} className="h-9" />
            <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove line ${i + 1}`} disabled={draft.lines.length === 1} onClick={() => set({ ...draft, lines: draft.lines.filter((_, j) => j !== i) })}><X size={14} aria-hidden /></Button>
          </div>
        ))}
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" size="sm" className="self-start" disabled={draft.lines.length >= 100} onClick={() => set({ ...draft, lines: [...draft.lines, { description: "", quantity: "1", unit_price: "" }] })}><Plus size={14} aria-hidden />Add a line</Button>
          <span className="text-sm tabular-nums text-ink-muted">Subtotal <span className="font-semibold text-ink">{/^[A-Z]{3}$/.test(draft.currency) ? money(centsText(subtotal), draft.currency) : centsText(subtotal)}</span></span>
        </div>
        {!linesOk && <span className="text-[12.5px] text-danger-ink">Each line needs a description, a quantity and a price with at most two decimals.</span>}
      </fieldset>
      <div className="flex items-center gap-2 pt-0.5">
        <Button type="submit" variant="primary" disabled={busy || !linesOk || !taxOk || !/^[A-Z]{3}$/.test(draft.currency)}>{busy ? "Creating…" : "Create draft"}</Button>
        <Button type="button" variant="ghost" onClick={onBack} disabled={busy}><ArrowLeft size={14} aria-hidden />Back</Button>
      </div>
    </form>
  );
}
