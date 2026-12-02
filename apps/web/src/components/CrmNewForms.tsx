import { useId, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { CalendarClock, X } from "lucide-react";
import { DEFAULT_CURRENCY, type Company, type Deal, type DealStage, type Person } from "@dayline/contracts";
import { Alert, Button, Field, Input, chipClass, cn, toast } from "@dayline/ui";
import { api, ApiError } from "../lib/api";
import { newKey } from "../lib/key";
import { RECORDS } from "../lib/module-registry";
import { createdToast, type MadeTask } from "../lib/created";
import { useSession } from "../lib/session";
import { useModules } from "../lib/modules";
import { addDays, dateText, localDate } from "../lib/time";
import { hrefOf } from "../genui/href";

const STAGES: { value: DealStage; label: string }[] = [
  { value: "lead", label: "Lead" }, { value: "qualified", label: "Qualified" }, { value: "proposal", label: "Proposal" },
  { value: "negotiation", label: "Negotiation" }, { value: "won", label: "Won" }, { value: "lost", label: "Lost" },
];

export interface CompanyCandidate { id: string; ref: string; name: string; domain: string | null }
/** The companies the server found for a name that matches several (`details.candidates`), if that was the error. */
export const candidatesOf = (e: unknown): CompanyCandidate[] =>
  e instanceof ApiError && e.code === "CONFLICT_STATE" ? ((e.details?.candidates as CompanyCandidate[] | undefined) ?? []) : [];

/** A collision (same email or domain) says which record already exists. */
function crmError(e: unknown): string {
  if (e instanceof ApiError && e.code === "CONFLICT_STATE" && e.details?.existing_ref) return `${e.message} It already exists; search for it instead of adding it again.`;
  return (e as Error).message;
}

/** Several companies share the name typed: pick one, and the save is sent again with it (Codex review C4). */
export function CompanyChoice({ error, busy, onPick }: { error: unknown; busy: boolean; onPick: (id: string) => void }) {
  const list = candidatesOf(error);
  if (!list.length) return error ? <Alert variant="error">{crmError(error)}</Alert> : null;
  return (
    <div role="group" aria-label="Which company?" className="flex flex-col gap-1.5 rounded-[12px] bg-panel-sunk p-2.5">
      <span className="text-sm font-medium">Several companies have that name. Which one?</span>
      {list.map((c) => (
        <Button key={c.id} type="button" size="sm" variant="secondary" className="justify-start" disabled={busy} onClick={() => onPick(c.id)}>
          {c.name}{c.domain ? ` · ${c.domain}` : ""}
        </Button>
      ))}
    </div>
  );
}

function useCompanyNames() {
  const { ws } = useSession();
  return useQuery({
    queryKey: ["crm", ws.id, "list", "company", "names"],
    queryFn: () => api.op(ws.id, "crm_list", { kind: "company", limit: 100 }),
    staleTime: 30_000,
  });
}

/** Undo for a CRM record just created: it goes to trash; a company typed on a person or deal stays (spec §6a). */
function undoable(ws: string, qc: QueryClient, label: string, rec: { ref: string; version: number }, tasks?: MadeTask[]) {
  createdToast(ws, label, { kind: "crm", ref: rec.ref, version: rec.version, tasks }, () => {
    if (tasks?.length) void qc.invalidateQueries({ queryKey: ["tasks", ws] });
    qc.removeQueries({ queryKey: ["crm", ws, "record", rec.ref] }); qc.removeQueries({ queryKey: ["crm", ws, "timeline", rec.ref] });
    void qc.invalidateQueries({ queryKey: ["crm", ws] });
  });
}

function Head({ heading, onClose, busy }: { heading: ReactNode; onClose: () => void; busy: boolean }) {
  return (
    <div className="form-head -mb-1 flex items-center justify-between gap-2">
      <div aria-hidden className="flex items-center gap-1.5 text-[17px] font-bold tracking-[-0.015em]">{heading}</div>
      <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={onClose} disabled={busy}><X size={16} aria-hidden /></Button>
    </div>
  );
}

/**
 * "+ New company" (founder, 2026-11-30: CRM had no way to add one): a name and an optional domain. A domain another
 * company already has is refused by the server with that company's ref, so the form offers to open it.
 */
export function CompanyForm({ heading, onCreated, onCancel }: { heading: ReactNode; onCreated: (href: string) => void; onCancel: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const id = useId();
  const [name, setName] = useState("");
  const [domain, setDomain] = useState("");
  const create = useMutation({
    mutationFn: () => api.op(ws.id, "crm_company_create", { name: name.trim(), domain: domain.trim() || undefined, idempotency_key: newKey() }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ["crm", ws.id] }); setName(""); setDomain(""); onCreated(RECORDS.crm.company.href(r.company.id)); undoable(ws.id, qc, "Company added", r.company); },
  });
  const existing = create.error instanceof ApiError && create.error.code === "CONFLICT_STATE" ? (create.error.details?.existing_ref as string | undefined) : undefined;
  const existingHref = existing ? hrefOf(existing) : null;
  return (
    <form className="flex flex-col gap-3.5 p-4" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !create.isPending) create.mutate(); }}>
      <Head heading={heading} onClose={onCancel} busy={create.isPending} />
      {existingHref ? (
        <div role="group" aria-label="Company already exists" className="flex items-center justify-between gap-3 rounded-[12px] bg-panel-sunk p-2.5 text-sm">
          <span>A company with that domain is already here.</span>
          <Button type="button" size="sm" variant="secondary" onClick={() => onCreated(existingHref)}>Open it</Button>
        </div>
      ) : create.error ? <Alert variant="error">{crmError(create.error)}</Alert> : null}
      <Field label="Name" htmlFor={`${id}-n`}><Input id={`${id}-n`} data-autofocus required value={name} onChange={(e) => setName(e.target.value)} maxLength={200} /></Field>
      <Field label="Domain" htmlFor={`${id}-d`}><Input id={`${id}-d`} placeholder="e.g. acme.com" value={domain} onChange={(e) => { create.reset(); setDomain(e.target.value); }} maxLength={255} /></Field>
      <div className="flex items-center gap-2 pt-1">
        <Button type="submit" variant="primary" disabled={create.isPending || !name.trim()}>{create.isPending ? "Saving…" : "Add company"}</Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={create.isPending}>Cancel</Button>
      </div>
    </form>
  );
}

/** "+ New" › Person: a name, an email and the company by name (found or created by the server, M9 plan decision 7). */
export function PersonForm({ heading, onCreated, onCancel }: { heading: ReactNode; onCreated: (href: string) => void; onCancel: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const id = useId();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [company, setCompany] = useState("");
  const companies = useCompanyNames();
  const create = useMutation({
    mutationFn: (companyId?: string) => api.op(ws.id, "crm_person_create", {
      name: name.trim(), email: email.trim() || undefined,
      ...(companyId ? { company_id: companyId } : { company_name: company.trim() || undefined }), idempotency_key: newKey(),
    }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ["crm", ws.id] }); setName(""); setEmail(""); setCompany(""); onCreated(RECORDS.crm.person.href(r.person.id)); undoable(ws.id, qc, "Person added", r.person); },
  });
  return (
    <form className="flex flex-col gap-3.5 p-4" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !create.isPending) create.mutate(undefined); }}>
      <Head heading={heading} onClose={onCancel} busy={create.isPending} />
      <CompanyChoice error={create.error} busy={create.isPending} onPick={(id) => create.mutate(id)} />
      <Field label="Name" htmlFor={`${id}-n`}><Input id={`${id}-n`} data-autofocus required value={name} onChange={(e) => setName(e.target.value)} maxLength={200} /></Field>
      <Field label="Email" htmlFor={`${id}-e`}><Input id={`${id}-e`} type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={320} /></Field>
      <Field label="Company" htmlFor={`${id}-c`}>
        <Input id={`${id}-c`} list={`${id}-cl`} value={company} onChange={(e) => { create.reset(); setCompany(e.target.value); }} maxLength={200} />
      </Field>
      <datalist id={`${id}-cl`}>{(companies.data?.kind === "company" ? companies.data.items : []).map((c) => <option key={c.id} value={c.name} />)}</datalist>
      <div className="flex items-center gap-2 pt-1">
        <Button type="submit" variant="primary" disabled={create.isPending || !name.trim()}>{create.isPending ? "Saving…" : "Add person"}</Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={create.isPending}>Cancel</Button>
      </div>
    </form>
  );
}

/** "+ New" › Deal: title, stage, amount and currency (USD every time; founder, 2026-11-30), expected close, company and contact. */
export function DealForm({ heading, onCreated, onCancel }: { heading: ReactNode; onCreated: (href: string) => void; onCancel: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const id = useId();
  const companies = useCompanyNames();
  const people = useQuery({ queryKey: ["crm", ws.id, "list", "person", "contacts"], queryFn: () => api.op(ws.id, "crm_list", { kind: "person", limit: 100 }), staleTime: 30_000 });
  const [title, setTitle] = useState("");
  const [stage, setStage] = useState<DealStage>("lead");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState<string>(DEFAULT_CURRENCY);
  const [close, setClose] = useState("");
  const [company, setCompany] = useState("");
  const [personId, setPersonId] = useState("");
  // A new deal starts with a next step, "Follow up" in 7 days, removable with one press (spec 2026-12-01 §3.1, K16).
  const { on } = useModules();
  const [followUp, setFollowUp] = useState(true);
  const followDate = addDays(localDate(ws.timezone), 7);
  const create = useMutation({
    mutationFn: async (companyId?: string) => {
      const r = await api.op(ws.id, "crm_deal_create", {
        title: title.trim(), stage,
        amount: amount.replace(/,/g, "").trim() || undefined, currency: amount.trim() ? (currency.trim() || DEFAULT_CURRENCY) : undefined,
        expected_close: close || undefined, person_id: personId || undefined,
        ...(companyId ? { company_id: companyId } : { company_name: company.trim() || undefined }),
        idempotency_key: newKey(),
      });
      const tasks: MadeTask[] = [];
      if (followUp && on("tasks") && stage !== "won" && stage !== "lost") {
        await api.op(ws.id, "tasks_create", { title: `Follow up on ${title.trim()}`.slice(0, 300), due_at: followDate, links: [{ ref: r.deal.ref, kind: "about" }], idempotency_key: newKey() })
          .then((t) => { tasks.push({ id: t.task.id, version: t.task.version }); })
          .catch((e: Error) => toast.error(`The deal is in, but its follow-up step wasn't: ${e.message}`));
      }
      return { ...r, tasks };
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["crm", ws.id] });
      qc.invalidateQueries({ queryKey: ["tasks", ws.id] });
      setTitle(""); setStage("lead"); setAmount(""); setCurrency(DEFAULT_CURRENCY); setClose(""); setCompany(""); setPersonId(""); setFollowUp(true);
      onCreated(RECORDS.crm.deal.href(r.deal.id));
      undoable(ws.id, qc, "Deal added", r.deal, r.tasks);
    },
  });
  return (
    <form className="flex flex-col gap-3.5 p-4" onSubmit={(e) => { e.preventDefault(); if (title.trim() && !create.isPending) create.mutate(undefined); }}>
      <Head heading={heading} onClose={onCancel} busy={create.isPending} />
      <CompanyChoice error={create.error} busy={create.isPending} onPick={(id) => create.mutate(id)} />
      <Field label="Title" htmlFor={`${id}-t`}><Input id={`${id}-t`} data-autofocus required value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Stage" htmlFor={`${id}-s`}>
          <select id={`${id}-s`} value={stage} onChange={(e) => setStage(e.target.value as DealStage)} className="h-9 rounded-control border border-field-line bg-card px-2.5 text-sm">
            {STAGES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        </Field>
        <Field label="Expected close" htmlFor={`${id}-d`}><Input id={`${id}-d`} type="date" value={close} onChange={(e) => setClose(e.target.value)} /></Field>
        <Field label="Amount" htmlFor={`${id}-a`}><Input id={`${id}-a`} inputMode="decimal" placeholder="e.g. 12,000" pattern={"\\d{1,3}(,?\\d{3}){0,3}(\\.\\d{1,2})?"} title="An amount, like 12,500 or 12500.50" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field label="Currency" htmlFor={`${id}-cur`}><Input id={`${id}-cur`} maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase())} /></Field>
      </div>
      <Field label="Company" htmlFor={`${id}-c`}>
        <Input id={`${id}-c`} list={`${id}-cl`} value={company} onChange={(e) => { create.reset(); setCompany(e.target.value); }} maxLength={200} />
      </Field>
      <datalist id={`${id}-cl`}>{(companies.data?.kind === "company" ? companies.data.items : []).map((c) => <option key={c.id} value={c.name} />)}</datalist>
      <Field label="Contact" htmlFor={`${id}-p`}>
        <select id={`${id}-p`} value={personId} onChange={(e) => setPersonId(e.target.value)} className="h-9 rounded-control border border-field-line bg-card px-2.5 text-sm">
          <option value="">None</option>
          {(people.data?.kind === "person" ? people.data.items : []).map((p) => <option key={p.id} value={p.id}>{p.name}{p.companyName ? ` · ${p.companyName}` : ""}</option>)}
        </select>
      </Field>
      {on("tasks") && stage !== "won" && stage !== "lost" && (followUp ? (
        <span className={cn(chipClass(), "gap-1.5 self-start pr-1")}>
          <CalendarClock size={13} aria-hidden />Next step: Follow up by {dateText(followDate)}
          <button type="button" aria-label="No follow-up step" onClick={() => setFollowUp(false)}
            className="relative grid size-4 place-items-center rounded-full text-ink-faint hover:bg-line hover:text-ink before:absolute before:-inset-2 before:content-['']"><X size={11} aria-hidden /></button>
        </span>
      ) : (
        <button type="button" className="self-start text-xs font-medium text-ink-muted underline-offset-2 hover:underline" onClick={() => setFollowUp(true)}>Add a follow-up in 7 days</button>
      ))}
      <div className="flex items-center gap-2 pt-1">
        <Button type="submit" variant="primary" disabled={create.isPending || !title.trim()}>{create.isPending ? "Saving…" : "Add deal"}</Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={create.isPending}>Cancel</Button>
      </div>
    </form>
  );
}
