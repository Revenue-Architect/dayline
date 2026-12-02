import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeft, Plus, Receipt, Send, X } from "lucide-react";
import { DEFAULT_CURRENCY, invoiceLifecycle, type Expense, type ExpenseCategory, type FinanceSummary, type Invoice, type InvoiceStatus } from "@dayline/contracts";
import { StatusPill, type StatusRole } from "../components/StatusPill";
import { Alert, Badge, Button, EmptyState, Field, Input, SegmentedTabs, Switch, Textarea, cn, listCardClass } from "@dayline/ui";
import { api, ApiError } from "../lib/api";
import { newKey } from "../lib/key";
import { createdToast } from "../lib/created";
import { NewMenu } from "../components/NewMenu";
import { InvoiceTiles } from "../components/RecordWidgets";
import { centsText, fractionToPercent, lineCents, percentToFraction } from "../lib/invoice-math";
import { Stat, Stats, money } from "../components/Widgets";
import { useSession } from "../lib/session";
import { dateText, localDate } from "../lib/time";
import { ConfirmButton } from "../components/ConfirmButton";
import { LinkPicker } from "../components/LinkPicker";
import { RecordActivityPanel, RecordAgentActions } from "../components/RecordAssist";
import { AgentRunLine } from "../components/AgentState";
import { LinkedRecords, ModuleOff } from "../components/LinkedRecords";
import { useModules } from "../lib/modules";
import { contextOf, linkedOf, recordOf } from "../lib/context";

export type FinanceTab = "invoices" | "expenses";
const TABS: { value: FinanceTab; label: string }[] = [{ value: "invoices", label: "Invoices" }, { value: "expenses", label: "Expenses" }];
const STATUS: Record<InvoiceStatus, string> = { draft: "Draft", sent: "Sent", paid: "Paid", void: "Void" };
const CATS: ExpenseCategory[] = ["software", "hardware", "subcontractor", "travel", "office", "other"];
/** The status as a person reads it: overdue first, and a sent invoice with some money in is "Partly paid" (derived, as KaizenOS does). */
/** Paid is done (ok); sent or partly paid waits on the client (info); overdue is late (danger); draft and void are parked. */
const statusRole = (i: Invoice): StatusRole => (i.overdue ? "danger" : i.status === "paid" ? "ok" : i.status === "sent" ? "info" : "neutral");
const statusLabel = (i: Invoice) => (i.overdue ? "Overdue" : i.status === "sent" && i.paid.amountValue > 0 ? "Partly paid" : STATUS[i.status]);
// The decimal string is formatted as is, so a large exact amount never rounds through a float (Codex L10).
const fmt = (amount: string | number, currency: string) => money(String(amount), currency);

/** Finance (ADR-044): invoices and expenses, with the month at a glance per currency. */
/** The page, or a calm note while the module is off (never its error text, E2E finding). */
export function FinanceScreen() {
  const { on, loading } = useModules();
  if (loading) return null;
  if (!on("finance")) return <ModuleOff title="Finance" />;
  return <FinanceScreenPage />;
}

function FinanceScreenPage() {
  const { ws } = useSession();
  const search = useSearch({ from: "/finance" });
  const nav = useNavigate({ from: "/finance" });
  const tab: FinanceTab = search.tab ?? "invoices";
  const summary = useQuery({ queryKey: ["finance", ws.id, "summary"], queryFn: () => api.op(ws.id, "finance_summary", {}) });
  return (
    <>
      <header className="page-head">
        <h1>Finance</h1>
        <div className="tools"><SegmentedTabs label="Finance records" idPrefix="fin-tab" panelId="fin-panel" value={tab} items={TABS} onChange={(t) => nav({ search: { tab: t, invoice: undefined }, replace: true })} /></div>
        {/* Invoices get the pill (spec §6); Expenses keep their add row at the top of the list (Q10). */}
        {tab === "invoices" && <div className="new"><NewMenu start="invoice" /></div>}
      </header>
      <div className="page-body flex flex-col gap-5" id="fin-panel" role="tabpanel" aria-labelledby={`fin-tab-${tab}`}>
        {/* The month at a glance as Stats (spec 2026-11-30 §7), one row per currency: never summed across currencies. */}
        {summary.data && summary.data.currencies.length > 0 && (
          <section aria-label="This month" className="flex flex-col gap-2.5">
            {summary.data.currencies.map((c, k) => {
              const cur = summary.data!.currencies.length > 1 ? ` · ${c.currency}` : "";
              const overdue = c.overdue.amountValue > 0;
              return (
                // The page's lead tile is the first currency's outstanding (identity kit, spec 2026-12-01 §4.3).
                <Stats key={c.currency} lead={k === 0}>
                  <Stat label={`Outstanding${cur}`} value={c.outstanding.amount} currency={c.currency} tone={overdue ? "danger" : undefined}
                    context={overdue ? `${summary.data!.overdueCount} overdue · ${fmt(c.overdue.amount, c.currency)}` : "Nothing overdue"} />
                  <Stat label={`In this month${cur}`} value={c.paidThisMonth.amount} currency={c.currency} tone={c.paidThisMonth.amountValue > 0 ? "ok" : undefined} context="Payments received" />
                  <Stat label={`Spent this month${cur}`} value={c.expensesThisMonth.amount} currency={c.currency} context="Expenses recorded" />
                </Stats>
              );
            })}
            {summary.data.drafts > 0 && tab === "invoices" && <span className="text-[12.5px] text-ink-faint">{summary.data.drafts} {summary.data.drafts === 1 ? "draft" : "drafts"} not sent yet</span>}
          </section>
        )}
        {tab === "invoices" ? <Invoices selected={search.invoice ?? null} onSelect={(id) => nav({ search: { tab, invoice: id ?? undefined }, replace: true })} /> : <Expenses />}
      </div>
    </>
  );
}

function Invoices({ selected, onSelect }: { selected: string | null; onSelect: (id: string | null) => void }) {
  const { ws } = useSession();
  const list = useQuery({ queryKey: ["finance", ws.id, "invoices"], queryFn: () => api.op(ws.id, "finance_list", { kind: "invoice", limit: 100 }) });
  const items = list.data?.kind === "invoice" ? list.data.items : [];
  return (
    <div className="inbox">
      <div className={"list-col flex flex-col gap-3" + (selected ? " has-detail" : "")}>
        {list.isError ? <Alert variant="error">Couldn't load invoices: {(list.error as Error).message}</Alert> : !list.isLoading && items.length === 0 ? <EmptyState>No invoices yet.</EmptyState> : items.map((i) => (
          <button key={i.id} type="button" aria-current={selected === i.id || undefined} onClick={() => onSelect(i.id)} className={cn(listCardClass({ selected: selected === i.id }), "flex w-full flex-col gap-1 text-left")}>
            <span className="flex w-full items-baseline justify-between gap-2"><span className="truncate font-medium">{i.number}{i.billTo ? ` · ${i.billTo}` : <span className="font-normal text-ink-muted"> · No client yet</span>}</span><span className="shrink-0 tabular-nums text-sm">{fmt(i.total.amount, i.currency)}</span></span>
            <span className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
              <StatusPill role={statusRole(i)}>{statusLabel(i)}</StatusPill>
              {i.dueDate && i.status === "sent" && <span>Due {dateText(i.dueDate)}</span>}
              {i.status === "sent" && i.paid.amountValue > 0 && <span>{fmt(i.balance.amount, i.currency)} left</span>}
            </span>
          </button>
        ))}
      </div>
      <div className={"detail-wrap" + (selected ? "" : " hidden-mobile")}>
        {selected && (
          <>
            <button type="button" className="back-narrow mb-2 min-h-11 items-center gap-1.5 text-sm font-semibold text-ink-muted" onClick={() => onSelect(null)}><ArrowLeft size={16} aria-hidden />Invoices</button>
            <InvoicePane key={selected} id={selected} onClosed={() => onSelect(null)} />
          </>
        )}
      </div>
    </div>
  );
}

type LineDraft = { description: string; quantity: string; unit_price: string };

function InvoicePane({ id, onClosed }: { id: string; onClosed: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const ref = `finance:invoice:${id}`;
  const ctx = useQuery({ queryKey: ["finance", ws.id, "one", id], queryFn: () => contextOf(ws.id, "finance:invoice", id) });
  const i = recordOf(ctx.data);
  const invalidate = () => qc.invalidateQueries({ queryKey: ["finance", ws.id] });
  const [lines, setLinesRaw] = useState<LineDraft[] | null>(null);
  const today = () => localDate(ws.timezone);
  const [pay, setPay] = useState({ amount: "", paid_on: today(), method: "" });
  const [meta, setMetaRaw] = useState<{ bill_to: string; due_date: string; tax: string; notes: string } | null>(null);
  // The version the edit started from: Save sends it, so a change made meanwhile (the agent, another tab) conflicts
  // instead of being overwritten by this form's older copy.
  const [base, setBase] = useState<number | null>(null);
  const begin = () => { if (base === null && i) setBase(i.version); };
  const setLines = (v: LineDraft[] | null) => { if (v) begin(); setLinesRaw(v); };
  const setMeta = (v: { bill_to: string; due_date: string; tax: string; notes: string } | null) => { if (v) begin(); setMetaRaw(v); };
  const stopEditing = () => { setLinesRaw(null); setMetaRaw(null); setBase(null); };
  const status = useMutation({ mutationFn: (action: "mark_sent" | "void") => api.op(ws.id, "finance_invoice_status", { invoice_id: id, expected_version: i!.version, action, idempotency_key: newKey() }), onSettled: invalidate });
  const saveDraft = useMutation({
    mutationFn: () => api.op(ws.id, "finance_invoice_update", {
      invoice_id: id, expected_version: base ?? i!.version, idempotency_key: newKey(),
      ...(lines ? { lines } : {}),
      ...(meta ? { bill_to: meta.bill_to.trim() || null, due_date: meta.due_date || null, notes: meta.notes.trim() || null, ...(i!.status === "draft" ? { tax_rate: percentToFraction(meta.tax)! } : {}) } : {}),
    }),
    onSuccess: () => { stopEditing(); invalidate(); },
  });
  const record = useMutation({ mutationFn: () => api.op(ws.id, "finance_payment_record", { invoice_id: id, amount: pay.amount.trim(), paid_on: pay.paid_on, method: pay.method.trim() || null, idempotency_key: newKey() }), onSuccess: () => { setPay({ amount: "", paid_on: today(), method: "" }); invalidate(); } });
  const [voiding, setVoiding] = useState<{ id: string; reason: string } | null>(null);
  const unpay = useMutation({ mutationFn: (v: { id: string; reason: string }) => api.op(ws.id, "finance_payment_void", { payment_id: v.id, reason: v.reason.trim(), idempotency_key: newKey() }), onSuccess: () => setVoiding(null), onSettled: invalidate });
  const remove = useMutation({ mutationFn: () => api.op(ws.id, "finance_invoice_delete", { invoice_id: id, expected_version: i!.version, idempotency_key: newKey() }), onSuccess: () => { invalidate(); onClosed(); } });
  if (ctx.isLoading) return <article className="detail" aria-busy="true" />;
  if (ctx.isError) return <article className="detail"><Alert variant="error">Couldn't load this invoice: {(ctx.error as Error).message}</Alert></article>;
  if (!i) return <article className="detail"><EmptyState>This invoice isn't here any more.</EmptyState></article>;
  const draft = i.status === "draft";
  // The lifecycle, shared with the server and the agent: open actions show; a blocked "Record as sent" says why.
  const life = invoiceLifecycle({ status: i.status, lineCount: i.lines.length, total: i.total.amount, livePayments: i.payments.filter((p) => !p.voidedAt).length });
  const editLines = lines ?? i.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_price: l.unitPrice }));
  const editing = lines !== null || meta !== null;
  const err = status.error ?? saveDraft.error ?? record.error ?? unpay.error ?? remove.error;
  const conflict = err instanceof ApiError && err.code === "CONFLICT_STATE";
  const preview = centsText(editLines.reduce((s, l) => s + lineCents(l.quantity, l.unit_price), 0n));
  return (
    <article className="detail flex flex-col gap-5" aria-label={i.number}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-2.5">
          <Receipt size={18} aria-hidden className="shrink-0 text-ink-muted" />
          <h2 className="m-0 min-w-0 text-[20px] font-bold tracking-[-0.02em]">{i.number}</h2>
          <StatusPill role={statusRole(i)}>{statusLabel(i)}</StatusPill>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <LinkPicker from={ref} modules={["crm", "projects", "tasks", "notes", "inbox", "calendar"]} exclude={new Set(linkedOf(ctx.data).map((l) => l.ref))} panelId={`inv-link-${id}`} onLinked={invalidate} />
          {draft && <Button size="sm" variant="primary" title={life.mark_sent?.message} disabled={status.isPending || !!life.mark_sent || editing} onClick={() => status.mutate("mark_sent")}><Send size={14} aria-hidden />Record as sent</Button>}
          {!life.void && <ConfirmButton label="Void" align="end" disabled={status.isPending} question={`Void ${i.number}? It stays on record as void.`} onConfirm={() => status.mutate("void")} />}
          {!life.delete && <ConfirmButton label="Delete" align="end" disabled={remove.isPending} question={`Delete the draft ${i.number}? This can't be undone.`} onConfirm={() => remove.mutate()} />}
        </div>
      </div>
      {err && <Alert variant={conflict ? "warn" : "error"}>{conflict ? `${(err as Error).message}. Cancel to see the latest, then edit again.` : (err as Error).message}</Alert>}
      <AgentRunLine refStr={ref} from="invoice" />
      <InvoiceTiles i={i} tz={ws.timezone} />

      {meta ? (
        <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
          <Field label="Bill to" htmlFor="inv-bt"><Input id="inv-bt" value={meta.bill_to} onChange={(e) => setMeta({ ...meta, bill_to: e.target.value })} /></Field>
          <Field label="Due" htmlFor="inv-due"><Input id="inv-due" type="date" value={meta.due_date} onChange={(e) => setMeta({ ...meta, due_date: e.target.value })} /></Field>
          {draft && <Field label="Tax %" htmlFor="inv-tax"><Input id="inv-tax" inputMode="decimal" placeholder="13" value={meta.tax} aria-invalid={percentToFraction(meta.tax) === null} aria-describedby={percentToFraction(meta.tax) === null ? "inv-tax-err" : undefined} onChange={(e) => setMeta({ ...meta, tax: e.target.value })} />{percentToFraction(meta.tax) === null && <span id="inv-tax-err" role="alert" className="text-xs text-danger-ink">A percent below 100, up to two decimals</span>}</Field>}
          <Field label="Notes" htmlFor="inv-notes"><Textarea id="inv-notes" value={meta.notes} onChange={(e) => setMeta({ ...meta, notes: e.target.value })} /></Field>
        </div>
      ) : (
        <dl className="m-0 grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-x-4 gap-y-3 text-sm">
          <div><dt className="text-xs text-ink-faint">Bill to</dt><dd className={cn("m-0", !i.billTo && "text-ink-muted")}>{i.billTo ?? "No client yet"}</dd></div>
          <div><dt className="text-xs text-ink-faint">Issued</dt><dd className="m-0">{i.issueDate ? dateText(i.issueDate) : "Not yet"}</dd></div>
          {!life.edit_details && <div className="col-span-full"><button type="button" className="text-xs font-medium text-ink-muted underline-offset-2 hover:underline" onClick={() => setMeta({ bill_to: i.billTo ?? "", due_date: i.dueDate ?? "", tax: fractionToPercent(i.taxRate), notes: i.notes ?? "" })}>Edit details</button></div>}
        </dl>
      )}

      <section aria-label="Lines" className="flex flex-col gap-2">
        <h3 className="m-0 text-[12.5px] font-semibold text-ink-muted">Lines</h3>
        <div className={draft ? "dl-md-table inv-lines is-edit" : "dl-md-table"}><table>
          <thead><tr><th>Description</th><th>Qty</th><th>Price</th><th className="text-right">Amount</th>{draft && <th aria-label="Remove" />}</tr></thead>
          <tbody>
            {(draft ? editLines.map((l) => ({ ...l, total: null as string | null })) : i.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_price: l.unitPrice, total: l.lineTotal as string | null }))).map((l, idx) => (
              <tr key={idx}>
                {draft ? (
                  <>
                    <td><Input aria-label={`Line ${idx + 1} description`} placeholder="Description" value={l.description} onChange={(e) => setLines(editLines.map((x, j) => (j === idx ? { ...x, description: e.target.value } : x)))} className="h-8" /></td>
                    <td><Input aria-label={`Line ${idx + 1} quantity`} inputMode="decimal" placeholder="Qty" value={l.quantity} onChange={(e) => setLines(editLines.map((x, j) => (j === idx ? { ...x, quantity: e.target.value } : x)))} className="h-8 w-16" /></td>
                    <td><Input aria-label={`Line ${idx + 1} price`} inputMode="decimal" placeholder="Price" value={l.unit_price} onChange={(e) => setLines(editLines.map((x, j) => (j === idx ? { ...x, unit_price: e.target.value } : x)))} className="h-8 w-24" /></td>
                    <td className="inv-amount text-right tabular-nums">{fmt(centsText(lineCents(l.quantity, l.unit_price)), i.currency)}</td>
                    <td><Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove line ${idx + 1}`} onClick={() => setLines(editLines.filter((_, j) => j !== idx))}><X size={14} aria-hidden /></Button></td>
                  </>
                ) : (
                  <><td>{l.description}</td><td className="tabular-nums">{l.quantity}</td><td className="tabular-nums">{fmt(l.unit_price, i.currency)}</td><td className="text-right tabular-nums">{fmt(l.total ?? centsText(lineCents(l.quantity, l.unit_price)), i.currency)}</td></>
                )}
              </tr>
            ))}
          </tbody>
        </table></div>
        {draft && <Button type="button" size="sm" className="self-start" onClick={() => setLines([...editLines, { description: "", quantity: "1", unit_price: "0" }])}><Plus size={14} aria-hidden />Add line</Button>}
        <dl className="m-0 ml-auto grid w-full max-w-[260px] grid-cols-2 gap-y-1 text-sm tabular-nums">
          <dt className="text-ink-muted">Subtotal</dt><dd className="m-0 text-right">{fmt(lines ? preview : i.subtotal.amount, i.currency)}</dd>
          <dt className="text-ink-muted">Tax {(Number(i.taxRate) * 100).toFixed(2).replace(/\.?0+$/, "")}%</dt><dd className="m-0 text-right">{lines ? "—" : fmt(i.tax.amount, i.currency)}</dd>
          <dt className="font-semibold">Total</dt><dd className="m-0 text-right font-semibold">{lines ? "Save to see" : fmt(i.total.amount, i.currency)}</dd>
          {i.paid.amountValue > 0 && <><dt className="text-ink-muted">Paid</dt><dd className="m-0 text-right">{fmt(i.paid.amount, i.currency)}</dd><dt className="font-semibold">Balance</dt><dd className="m-0 text-right font-semibold">{fmt(i.balance.amount, i.currency)}</dd></>}
        </dl>
        {editing && (
          <div className="flex gap-2">
            <Button variant="primary" disabled={saveDraft.isPending || (!!meta && draft && percentToFraction(meta.tax) === null) || editLines.some((l) => !l.description.trim() || !/^\d{1,12}(\.\d{1,2})?$/.test(l.unit_price) || !/^\d{1,10}(\.\d{1,2})?$/.test(l.quantity))} onClick={() => saveDraft.mutate()}>{saveDraft.isPending ? "Saving…" : "Save"}</Button>
            <Button variant="ghost" onClick={() => { stopEditing(); invalidate(); }}>Cancel</Button>
          </div>
        )}
      </section>

      {i.status !== "draft" && (
        <section aria-label="Payments" className="flex flex-col gap-2">
          <h3 className="m-0 text-[12.5px] font-semibold text-ink-muted">Payments</h3>
          {i.payments.map((p) => (
            <div key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
              <span className={cn("tabular-nums", p.voidedAt && "text-ink-faint line-through")}>{fmt(p.amount, i.currency)}</span>
              <span className="min-w-0 flex-1 text-ink-muted">{dateText(p.paidOn)}{p.method ? ` · ${p.method}` : ""}{p.voidedAt ? ` · void: ${p.voidReason}` : ""}</span>
              {!p.voidedAt && i.status !== "void" && (voiding?.id === p.id ? (
                <form className="flex basis-full gap-2" onSubmit={(e) => { e.preventDefault(); if (voiding.reason.trim() && !unpay.isPending) unpay.mutate(voiding); }}>
                  <Input aria-label="Why void this payment" placeholder="Reason" value={voiding.reason} onChange={(e) => setVoiding({ id: p.id, reason: e.target.value })} className="h-8 min-w-0 flex-1" autoFocus />
                  <Button type="submit" size="sm" className="h-8" disabled={!voiding.reason.trim() || unpay.isPending}>Void payment</Button>
                  <Button type="button" variant="ghost" size="sm" className="h-8" onClick={() => setVoiding(null)}>Cancel</Button>
                </form>
              ) : (
                <button type="button" className="text-xs font-medium text-ink-muted underline-offset-2 hover:underline" onClick={() => setVoiding({ id: p.id, reason: "" })}>Void</button>
              ))}
            </div>
          ))}
          {!life.record_payment && (
            <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (/^\d{1,12}(\.\d{1,2})?$/.test(pay.amount.trim()) && !record.isPending) record.mutate(); }}>
              <Input aria-label="Payment amount" inputMode="decimal" placeholder={i.balance.amount} value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} className="h-9 w-32" />
              <Input aria-label="Paid on" type="date" value={pay.paid_on} onChange={(e) => setPay({ ...pay, paid_on: e.target.value })} className="h-9 w-40" />
              <Input aria-label="Method" placeholder="Method" value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })} className="h-9 min-w-0 flex-1 basis-32" />
              <Button type="submit" size="sm" className="h-9" disabled={!pay.amount.trim() || record.isPending}>Record payment</Button>
            </form>
          )}
        </section>
      )}
      <LinkedRecords linked={linkedOf(ctx.data)} />
      <RecordAgentActions refStr={ref} title={i.number} facts={{ status: i.status, balance: i.balance.amountValue }} />
      <RecordActivityPanel refStr={ref} />
    </article>
  );
}

function Expenses() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const today = () => localDate(ws.timezone);
  const list = useQuery({ queryKey: ["finance", ws.id, "expenses"], queryFn: () => api.op(ws.id, "finance_list", { kind: "expense", limit: 100 }) });
  // Every expense starts on USD, every time (founder: USD for everything, 2026-11-30); the field still takes another code.
  const [f, setF] = useState({ description: "", category: "other" as ExpenseCategory, vendor: "", amount: "", currency: DEFAULT_CURRENCY as string, incurred_on: today(), billable: false });
  const currency = f.currency;
  const add = useMutation({
    mutationFn: () => api.op(ws.id, "finance_expense_create", { ...f, description: f.description.trim(), vendor: f.vendor.trim() || null, amount: f.amount.trim(), idempotency_key: newKey() }),
    onSuccess: (r) => {
      setF({ ...f, description: "", vendor: "", amount: "", currency: DEFAULT_CURRENCY }); qc.invalidateQueries({ queryKey: ["finance", ws.id] });
      createdToast(ws.id, "Expense added", { kind: "expense", id: r.expense.id, version: r.expense.version }, () => qc.invalidateQueries({ queryKey: ["finance", ws.id] }));
    },
  });
  const del = useMutation({ mutationFn: (e: Expense) => api.op(ws.id, "finance_expense_delete", { expense_id: e.id, expected_version: e.version, idempotency_key: newKey() }), onSettled: () => qc.invalidateQueries({ queryKey: ["finance", ws.id] }) });
  const sel = "h-9 rounded-control border border-field-line bg-card px-2.5 text-sm";
  const expenses = list.data?.kind === "expense" ? list.data.items : [];
  const ok = f.description.trim() && /^\d{1,12}(\.\d{1,2})?$/.test(f.amount.trim()) && /^[A-Z]{3}$/.test(currency);
  return (
    <div className="flex flex-col gap-3">
      <form className={listCardClass({ className: "flex flex-wrap items-end gap-2" })} onSubmit={(e) => { e.preventDefault(); if (ok && !add.isPending) add.mutate(); }}>
        <label className="exp-field min-w-0 flex-1 basis-48">Expense<Input placeholder="What was it?" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} className="h-9" /></label>
        <label className="exp-field w-32">Vendor<Input value={f.vendor} onChange={(e) => setF({ ...f, vendor: e.target.value })} className="h-9" /></label>
        <label className="exp-field">Category<select className={sel} value={f.category} onChange={(e) => setF({ ...f, category: e.target.value as ExpenseCategory })}>{CATS.map((c) => <option key={c} value={c}>{c[0]!.toUpperCase() + c.slice(1)}</option>)}</select></label>
        <label className="exp-field w-28">Amount<Input inputMode="decimal" placeholder="49.00" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} className="h-9" /></label>
        <label className="exp-field w-16">Currency<Input maxLength={3} value={currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} className="h-9" /></label>
        <label className="exp-field w-40">Date<Input type="date" value={f.incurred_on} onChange={(e) => setF({ ...f, incurred_on: e.target.value })} className="h-9" /></label>
        <label className="flex h-9 items-center gap-2 text-sm text-ink-muted"><Switch checked={f.billable} onCheckedChange={(v) => setF({ ...f, billable: v })} aria-label="Billable" />Billable</label>
        <Button type="submit" variant="primary" className="h-9" disabled={!ok || add.isPending}><Plus size={14} aria-hidden />Add</Button>
        {!ok && (f.description || f.amount) && <p className="m-0 basis-full text-[12.5px] text-ink-muted">{!f.description.trim() ? "Add what it was." : !/^\d{1,12}(\.\d{1,2})?$/.test(f.amount.trim()) ? "Add the amount, like 49.00." : "Use a three-letter currency, like USD."}</p>}
      </form>
      {(add.error || del.error) && <Alert variant="error">{((add.error ?? del.error) as Error).message}</Alert>}
      {list.isError ? <Alert variant="error">Couldn't load expenses: {(list.error as Error).message}</Alert> : !list.isLoading && expenses.length === 0 ? <EmptyState>No expenses yet.</EmptyState> : (
        <div className="flex flex-col gap-1.5" role="list" aria-label="Expenses">
          {expenses.map((e) => (
            <div key={e.id} role="listitem" className="flex items-center gap-3 rounded-[12px] bg-panel px-3 py-2.5 hover:bg-panel-sunk">
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{e.description}</div>
                <div className="text-xs text-ink-muted">{[e.vendor, e.category, dateText(e.incurredOn), e.billable ? (e.invoiceId ? "billed" : "billable") : null].filter(Boolean).join(" · ")}</div>
              </div>
              <span className="shrink-0 tabular-nums">{fmt(e.amount, e.currency)}</span>
              <LinkPicker from={e.ref} modules={["projects", "crm", "tasks", "inbox", "finance"]} exclude={new Set([e.ref])} panelId={`exp-link-${e.id}`} onLinked={() => qc.invalidateQueries({ queryKey: ["projects", ws.id] })} />
              <ConfirmButton label="Delete" align="end" disabled={del.isPending} question={`Delete "${e.description}"?`} onConfirm={() => del.mutate(e)} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
