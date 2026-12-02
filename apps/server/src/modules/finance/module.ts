import { newId } from "../../core/ids.js";
import {
  ExpenseCreateInput, ExpenseDeleteInput, ExpenseUpdateInput, FinanceListInput, FinanceSummaryInput, InvoiceCreateInput,
  InvoiceDeleteInput, InvoiceStatusInput, InvoiceUpdateInput, PaymentRecordInput, PaymentVoidInput, financeManifest,
  type Amount, type Expense, type ExpenseCategory, type FinanceSummary, type Invoice, type InvoiceAction, type InvoiceStatus,
  invoiceLifecycle, openInvoiceActions,
} from "@dayline/contracts";
import type { Db, Tx } from "../../db/pool.js";
import { AppError } from "../../core/errors.js";
import { sameVersion } from "../../core/records.js";
import type { Links } from "../../core/links.js";
import { defineOp, type OpChange, type OpScope, type ServerModule } from "../../core/operations.js";

/** An exact amount from SQL (already two places) as the API's string, plus a number for charts only. */
const money = (s: string | null | undefined): Amount => { const v = s ?? "0.00"; return { amount: /^-?\d+\.\d{2}$/.test(v) ? v : Number(v).toFixed(2), amountValue: Number(v) }; };
/** Reads that must agree with each other (totals, lines, payments, counts) come from one snapshot. */
async function snapshot<T>(db: Db, fn: (q: Tx) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try { await c.query("begin isolation level repeatable read read only"); const out = await fn(c); await c.query("commit"); return out; }
  catch (e) { await c.query("rollback").catch(() => {}); throw e; }
  finally { c.release(); }
}

interface IRow {
  id: string; number: string; status: InvoiceStatus; bill_to: string | null; issue_date: string | null; due_date: string | null;
  currency: string; tax_rate: string; notes: string | null; sent_at: string | null; paid_at: string | null; voided_at: string | null;
  version: number; created_by: string; created_at: string; updated_at: string;
  subtotal: string; tax: string; total: string; paid: string; balance: string; overdue: boolean;
}
interface ERow {
  id: string; description: string; category: ExpenseCategory; vendor: string | null; amount: string; currency: string; incurred_on: string;
  billable: boolean; invoice_id: string | null; notes: string | null; version: number; created_by: string; created_at: string; updated_at: string;
}

/** Invoices with their exact totals (numeric in SQL), overdue in the workspace's time zone. */
const INVOICE_SELECT = `
  select i.id, i.number, i.status, i.bill_to, i.issue_date::text as issue_date, i.due_date::text as due_date, trim(i.currency) as currency,
         i.tax_rate::text as tax_rate, i.notes, i.sent_at, i.paid_at, i.voided_at, i.version, i.created_by, i.created_at, i.updated_at,
         round(coalesce(l.sub, 0), 2)::text as subtotal,
         round(coalesce(l.sub, 0) * i.tax_rate, 2)::text as tax,
         round(coalesce(l.sub, 0) + round(coalesce(l.sub, 0) * i.tax_rate, 2), 2)::text as total,
         round(coalesce(p.paid, 0), 2)::text as paid,
         round(greatest(coalesce(l.sub, 0) + round(coalesce(l.sub, 0) * i.tax_rate, 2) - coalesce(p.paid, 0), 0), 2)::text as balance,
         (i.status = 'sent' and i.due_date is not null and i.due_date < (now() at time zone w.timezone)::date
           and coalesce(p.paid, 0) < coalesce(l.sub, 0) + round(coalesce(l.sub, 0) * i.tax_rate, 2)) as overdue
    from finance_invoices i
    join workspaces w on w.id = i.workspace_id
    left join (select workspace_id, invoice_id, sum(round(quantity * unit_price, 2)) as sub from finance_invoice_lines group by workspace_id, invoice_id) l
      on l.workspace_id = i.workspace_id and l.invoice_id = i.id
    left join (select workspace_id, invoice_id, sum(amount) as paid from finance_payments where voided_at is null group by workspace_id, invoice_id) p
      on p.workspace_id = i.workspace_id and p.invoice_id = i.id`;

async function enrichInvoices(q: Db | Tx, ws: string, rows: IRow[]): Promise<Invoice[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const lines = (await q.query<{ id: string; invoice_id: string; description: string; quantity: string; unit_price: string; line_total: string; position: number }>(
    `select id, invoice_id, description, quantity::text as quantity, unit_price::text as unit_price, round(quantity * unit_price, 2)::text as line_total, position
       from finance_invoice_lines where workspace_id=$1 and invoice_id = any($2::text[]) order by position, id`, [ws, ids])).rows;
  const pays = (await q.query<{ id: string; invoice_id: string; amount: string; paid_on: string; method: string | null; note: string | null; voided_at: string | null; void_reason: string | null }>(
    `select id, invoice_id, amount::text as amount, paid_on::text as paid_on, method, note, voided_at, void_reason from finance_payments
      where workspace_id=$1 and invoice_id = any($2::text[]) order by paid_on, created_at`, [ws, ids])).rows;
  return rows.map((r) => {
    const total = money(r.total), paid = money(r.paid);
    const ls = lines.filter((l) => l.invoice_id === r.id);
    const live = pays.filter((p) => p.invoice_id === r.id && !p.voided_at).length;
    return {
      id: r.id, ref: `finance:invoice:${r.id}`, number: r.number, status: r.status, billTo: r.bill_to, issueDate: r.issue_date, dueDate: r.due_date,
      currency: r.currency, taxRate: r.tax_rate, notes: r.notes, sentAt: r.sent_at, paidAt: r.paid_at, voidedAt: r.voided_at,
      version: r.version, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
      subtotal: money(r.subtotal), tax: money(r.tax), total, paid, balance: money(r.balance),
      overdue: r.overdue,
      actions: openInvoiceActions({ status: r.status, lineCount: ls.length, total: total.amount, livePayments: live }),
      lines: ls.map((l) => ({ id: l.id, description: l.description, quantity: l.quantity, unitPrice: l.unit_price, lineTotal: l.line_total, position: l.position })),
      payments: pays.filter((p) => p.invoice_id === r.id).map((p) => ({ id: p.id, amount: money(p.amount).amount, amountValue: Number(p.amount), paidOn: p.paid_on, method: p.method, note: p.note, voidedAt: p.voided_at, voidReason: p.void_reason })),
    };
  });
}
async function loadInvoice(q: Db | Tx, ws: string, id: string): Promise<Invoice | null> {
  const r = (await q.query<IRow>(`${INVOICE_SELECT} where i.workspace_id=$1 and i.id=$2`, [ws, id])).rows;
  return (await enrichInvoices(q, ws, r))[0] ?? null;
}
/** Refuse `action` with the lifecycle's own reason unless it is open for this invoice now (read under its lock). */
function allow(i: Invoice, action: InvoiceAction) {
  const block = invoiceLifecycle({ status: i.status, lineCount: i.lines.length, total: i.total.amount, livePayments: i.payments.filter((p) => !p.voidedAt).length })[action];
  if (block) throw new AppError(block.code, block.message);
}
async function lockInvoice(tx: Tx, ws: string, id: string) {
  const r = (await tx.query<{ id: string; status: InvoiceStatus; version: number }>("select id, status, version from finance_invoices where workspace_id=$1 and id=$2 for update", [ws, id])).rows[0];
  if (!r) throw new AppError("NOT_FOUND", "invoice not found");
  return r;
}
async function replaceLines(tx: Tx, ws: string, invoiceId: string, lines: { description: string; quantity: string; unit_price: string }[]) {
  await tx.query("delete from finance_invoice_lines where workspace_id=$1 and invoice_id=$2", [ws, invoiceId]);
  for (const [i, l] of lines.entries()) {
    await tx.query("insert into finance_invoice_lines(workspace_id,id,invoice_id,description,quantity,unit_price,position) values ($1,$2,$3,$4,$5,$6,$7)",
      [ws, newId("lin"), invoiceId, l.description, l.quantity, l.unit_price, i]);
  }
}

const toExpense = (r: ERow): Expense => ({
  id: r.id, ref: `finance:expense:${r.id}`, description: r.description, category: r.category, vendor: r.vendor,
  amount: money(r.amount).amount, amountValue: Number(r.amount), currency: r.currency.trim(), incurredOn: r.incurred_on, billable: r.billable,
  invoiceId: r.invoice_id, notes: r.notes, version: r.version, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});
const EXPENSE_COLS = "id, description, category, vendor, amount::text as amount, currency, incurred_on::text as incurred_on, billable, invoice_id, notes, version, created_by, created_at, updated_at";

async function unlinkAll(tx: Tx, ws: string, ref: string) {
  await tx.query("delete from entity_links where workspace_id=$1 and (from_ref=$2 or to_ref=$2)", [ws, ref]);
}
async function addLinks(tx: Tx, scope: OpScope, links: Links, ref: string, list: { ref: string; kind?: string }[] | undefined, changes: OpChange[]) {
  for (const l of list ?? []) if (await links.add(tx, scope.workspaceId, ref, l.ref, l.kind ?? "related", scope.actor, scope.principal)) changes.push({ verb: "link.created", ref, after: { to: l.ref, kind: l.kind } });
}

const GUIDE = [
  "Finance holds invoices (finance:invoice: lines, tax rate, currency, status draft → sent → paid, or void) and expenses (finance:expense).",
  "Every invoice lists the `actions` you can take now (edit_details, edit_lines, mark_sent, record_payment, void); do only those, anything else is refused with its reason. Deleting a draft is the person's.",
  "Draft an invoice only when the person asks, as status draft. Never mark one sent, void it or record a payment unless the person tells you it happened.",
  "Emailing an invoice or chasing a payment is outward: publish an approval card with on_approve; never send yourself.",
  "Link an invoice or expense to its client company (crm) and project (projects) with workspace_link, or links on create.",
  "Amounts are decimals with two places in their own currency; never add different currencies together. finance_summary gives outstanding, overdue and this month per currency.",
  "New invoices and expenses are in USD unless the person names another currency. Never change the currency or amount of an existing record to convert it.",
  "When woken for finance.invoice.paid: if a task waits on that payment (linked to the invoice), complete it and say so on one card with dedupe_key \"invoice-paid:<invoice id>\".",
].join(" ");

export function financeModule(db: Db, links: Links): ServerModule {
  const inv = (i: Invoice, verb: string, extra: Partial<OpChange> = {}): OpChange => ({ verb, ref: i.ref, title: `${i.number}${i.billTo ? ` · ${i.billTo}` : ""}`, ...extra });
  return {
    manifest: financeManifest,
    guide: GUIDE,
    operations: [
      defineOp({
        name: "finance_invoice_create", module: "finance", effect: "write", actors: ["human", "agent"], input: InvoiceCreateInput,
        tool: { description: "Create a draft invoice (bill_to, currency (USD when left out), dates, tax_rate as a fraction, lines). It gets the next number." },
        handler: async ({ tx, scope }, input) => {
          await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${scope.workspaceId}|finance-invoice-number`]);
          const n = (await tx.query<{ n: number }>(
            "select coalesce(max((regexp_match(number, '(\\d+)$'))[1]::int), 0) + 1 as n from finance_invoices where workspace_id=$1", [scope.workspaceId])).rows[0]!.n;
          const id = newId("inv");
          const number = `INV-${String(n).padStart(4, "0")}`;
          await tx.query(
            `insert into finance_invoices(workspace_id,id,number,bill_to,issue_date,due_date,currency,tax_rate,notes,created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [scope.workspaceId, id, number, input.bill_to ?? null, input.issue_date ?? null, input.due_date ?? null, input.currency, input.tax_rate ?? "0", input.notes ?? null, scope.actor]);
          await replaceLines(tx, scope.workspaceId, id, input.lines);
          const i = (await loadInvoice(tx, scope.workspaceId, id))!;
          const changes: OpChange[] = [inv(i, "finance.invoice.created")];
          await addLinks(tx, scope, links, i.ref, input.links, changes);
          return { result: { invoice: i }, changes };
        },
      }),
      defineOp({
        name: "finance_invoice_update", module: "finance", effect: "write", actors: ["human", "agent"], input: InvoiceUpdateInput,
        tool: { description: "Change an invoice: bill_to, dates and notes until it is void; currency, tax_rate and lines only while it is a draft. Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = await lockInvoice(tx, scope.workspaceId, input.invoice_id);
          sameVersion(cur, input.expected_version, "invoice");
          const before = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
          allow(before, "edit_details");
          if (input.lines !== undefined || input.currency !== undefined || input.tax_rate !== undefined) allow(before, "edit_lines");
          await tx.query(
            `update finance_invoices set bill_to=$3, issue_date=$4, due_date=$5, currency=$6, tax_rate=$7, notes=$8, version=version+1, updated_at=now() where workspace_id=$1 and id=$2`,
            [scope.workspaceId, cur.id, input.bill_to !== undefined ? input.bill_to : before.billTo, input.issue_date !== undefined ? input.issue_date : before.issueDate,
              input.due_date !== undefined ? input.due_date : before.dueDate, input.currency ?? before.currency, input.tax_rate ?? before.taxRate, input.notes !== undefined ? input.notes : before.notes]);
          if (input.lines) await replaceLines(tx, scope.workspaceId, cur.id, input.lines);
          const i = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
          return { result: { invoice: i }, changes: [inv(i, "finance.invoice.updated", { before: { version: cur.version }, after: { version: i.version } })] };
        },
      }),
      defineOp({
        name: "finance_invoice_status", module: "finance", effect: "write", actors: ["human", "agent"], input: InvoiceStatusInput,
        tool: { description: "Record that the person sent an invoice (mark_sent) or cancel a sent one (void). Dayline itself sends nothing. Only when the person says so." },
        handler: async ({ tx, scope }, input) => {
          const cur = await lockInvoice(tx, scope.workspaceId, input.invoice_id);
          sameVersion(cur, input.expected_version, "invoice");
          const now = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
          if (input.action === "mark_sent") {
            allow(now, "mark_sent");
            await tx.query(
              `update finance_invoices i set status='sent', sent_at=now(), issue_date=coalesce(i.issue_date, (now() at time zone w.timezone)::date), version=i.version+1, updated_at=now()
                 from workspaces w where i.workspace_id=$1 and i.id=$2 and w.id=i.workspace_id`, [scope.workspaceId, cur.id]);
            const i = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
            return { result: { invoice: i }, changes: [inv(i, "finance.invoice.sent")] };
          }
          allow(now, "void");
          await tx.query("update finance_invoices set status='void', voided_at=now(), version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
          const i = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
          return { result: { invoice: i }, changes: [inv(i, "finance.invoice.voided")] };
        },
      }),
      defineOp({
        name: "finance_invoice_delete", module: "finance", effect: "write", actors: ["human"], input: InvoiceDeleteInput,
        handler: async ({ tx, scope }, input) => {
          const cur = await lockInvoice(tx, scope.workspaceId, input.invoice_id);
          sameVersion(cur, input.expected_version, "invoice");
          const i = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
          allow(i, "delete");
          await tx.query("delete from finance_invoices where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
          await unlinkAll(tx, scope.workspaceId, i.ref);
          return { result: { deleted: i.ref }, changes: [inv(i, "finance.invoice.deleted")] };
        },
      }),
      defineOp({
        name: "finance_payment_record", module: "finance", effect: "write", actors: ["human", "agent"], input: PaymentRecordInput,
        tool: { description: "Record a payment received on a sent invoice; when the balance reaches zero it becomes paid. Only when the person says the money arrived." },
        handler: async ({ tx, scope }, input) => {
          const cur = await lockInvoice(tx, scope.workspaceId, input.invoice_id);
          const open = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
          allow(open, "record_payment");
          const over = (await tx.query<{ over: boolean }>("select $1::numeric > $2::numeric as over", [input.amount, open.balance.amount])).rows[0]!.over;
          if (over) throw new AppError("VALIDATION", `that is more than the ${open.balance.amount} ${open.currency} still owed`, { balance: open.balance.amount });
          await tx.query("insert into finance_payments(workspace_id,id,invoice_id,amount,paid_on,method,note,created_by) values ($1,$2,$3,$4,$5,$6,$7,$8)",
            [scope.workspaceId, newId("pay"), cur.id, input.amount, input.paid_on, input.method ?? null, input.note ?? null, scope.actor]);
          let i = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
          const changes: OpChange[] = [inv(i, "finance.payment.recorded", { after: { amount: input.amount } })];
          if (i.balance.amount === "0.00") {
            await tx.query("update finance_invoices set status='paid', paid_at=now(), version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
            i = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
            changes.push(inv(i, "finance.invoice.paid"));
          } else {
            await tx.query("update finance_invoices set version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
            i = (await loadInvoice(tx, scope.workspaceId, cur.id))!;
          }
          return { result: { invoice: i }, changes };
        },
      }),
      defineOp({
        name: "finance_payment_void", module: "finance", effect: "write", actors: ["human"], input: PaymentVoidInput,
        handler: async ({ tx, scope }, input) => {
          const p = (await tx.query<{ invoice_id: string; amount: string }>("select invoice_id, amount::text as amount from finance_payments where workspace_id=$1 and id=$2", [scope.workspaceId, input.payment_id])).rows[0];
          if (!p) throw new AppError("NOT_FOUND", "payment not found");
          await lockInvoice(tx, scope.workspaceId, p.invoice_id);
          // Under the invoice lock, so the same payment can't be voided twice.
          const done = await tx.query("update finance_payments set voided_at=now(), void_reason=$3 where workspace_id=$1 and id=$2 and voided_at is null returning id", [scope.workspaceId, input.payment_id, input.reason]);
          if (!done.rowCount) throw new AppError("CONFLICT_STATE", "that payment is already void");
          // The status follows what is still paid: a paid invoice goes back to sent only if a balance remains.
          const left = (await loadInvoice(tx, scope.workspaceId, p.invoice_id))!;
          const reopen = left.status === "paid" && left.balance.amount !== "0.00";
          await tx.query("update finance_invoices set status = case when $3 then 'sent' else status end, paid_at = case when $3 then null else paid_at end, version=version+1, updated_at=now() where workspace_id=$1 and id=$2",
            [scope.workspaceId, p.invoice_id, reopen]);
          const i = (await loadInvoice(tx, scope.workspaceId, p.invoice_id))!;
          return { result: { invoice: i }, changes: [inv(i, "finance.payment.voided", { before: { amount: p.amount }, after: { reason: input.reason } })] };
        },
      }),
      defineOp({
        name: "finance_expense_create", module: "finance", effect: "write", actors: ["human", "agent"], input: ExpenseCreateInput,
        tool: { description: "Record an expense (description, category, vendor, amount, currency (USD when left out), date, billable)." },
        handler: async ({ tx, scope }, input) => {
          const id = newId("exp");
          await tx.query(
            `insert into finance_expenses(workspace_id,id,description,category,vendor,amount,currency,incurred_on,billable,notes,created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [scope.workspaceId, id, input.description, input.category, input.vendor ?? null, input.amount, input.currency, input.incurred_on, input.billable ?? false, input.notes ?? null, scope.actor]);
          const e = toExpense((await tx.query<ERow>(`select ${EXPENSE_COLS} from finance_expenses where workspace_id=$1 and id=$2`, [scope.workspaceId, id])).rows[0]!);
          const changes: OpChange[] = [{ verb: "finance.expense.created", ref: e.ref, title: e.description }];
          await addLinks(tx, scope, links, e.ref, input.links, changes);
          return { result: { expense: e }, changes };
        },
      }),
      defineOp({
        name: "finance_expense_update", module: "finance", effect: "write", actors: ["human", "agent"], input: ExpenseUpdateInput,
        tool: { description: "Change an expense, or mark it billed on an invoice (invoice_id). Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<ERow>(`select ${EXPENSE_COLS} from finance_expenses where workspace_id=$1 and id=$2 for update`, [scope.workspaceId, input.expense_id])).rows[0];
          if (!cur) throw new AppError("NOT_FOUND", "expense not found");
          sameVersion(cur, input.expected_version, "expense");
          if (input.invoice_id) await lockInvoice(tx, scope.workspaceId, input.invoice_id);
          await tx.query(
            `update finance_expenses set description=$3, category=$4, vendor=$5, amount=$6, currency=$7, incurred_on=$8, billable=$9, invoice_id=$10, notes=$11, version=version+1, updated_at=now()
              where workspace_id=$1 and id=$2`,
            [scope.workspaceId, cur.id, input.description ?? cur.description, input.category ?? cur.category, input.vendor !== undefined ? input.vendor : cur.vendor,
              input.amount ?? cur.amount, input.currency ?? cur.currency.trim(), input.incurred_on ?? cur.incurred_on, input.billable ?? cur.billable,
              input.invoice_id !== undefined ? input.invoice_id : cur.invoice_id, input.notes !== undefined ? input.notes : cur.notes]);
          const e = toExpense((await tx.query<ERow>(`select ${EXPENSE_COLS} from finance_expenses where workspace_id=$1 and id=$2`, [scope.workspaceId, cur.id])).rows[0]!);
          return { result: { expense: e }, changes: [{ verb: "finance.expense.updated", ref: e.ref, title: e.description, before: { version: cur.version }, after: { version: e.version } }] };
        },
      }),
      defineOp({
        name: "finance_expense_delete", module: "finance", effect: "write", actors: ["human"], input: ExpenseDeleteInput,
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<ERow>(`select ${EXPENSE_COLS} from finance_expenses where workspace_id=$1 and id=$2 for update`, [scope.workspaceId, input.expense_id])).rows[0];
          if (!cur) throw new AppError("NOT_FOUND", "expense not found");
          sameVersion(cur, input.expected_version, "expense");
          await tx.query("delete from finance_expenses where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
          await unlinkAll(tx, scope.workspaceId, `finance:expense:${cur.id}`);
          return { result: { deleted: `finance:expense:${cur.id}` }, changes: [{ verb: "finance.expense.deleted", ref: `finance:expense:${cur.id}`, title: cur.description }] };
        },
      }),
      defineOp({
        name: "finance_list", module: "finance", effect: "read", actors: ["human", "agent"], input: FinanceListInput,
        tool: { description: "List invoices (filter by status or overdue) or expenses, newest first, with exact totals." },
        direct: async (scope, input) => {
          const q = input.query?.trim() || null;
          if (input.kind === "invoice") return snapshot(db, async (s) => {
            const r = await s.query<IRow>(
              `select * from (${INVOICE_SELECT} where i.workspace_id=$1) x
                where ($2::text is null or x.status = $2) and ($3::boolean is not true or x.overdue)
                  and ($4::text is null or x.number ilike '%' || $4 || '%' or coalesce(x.bill_to, '') ilike '%' || $4 || '%')
                order by case x.status when 'draft' then 0 when 'sent' then 1 when 'paid' then 2 else 3 end, coalesce(x.issue_date, x.created_at::date::text) desc, x.number desc
                limit $5`,
              [scope.workspaceId, input.status ?? null, input.overdue ?? null, q, input.limit]);
            return { kind: "invoice", items: await enrichInvoices(s, scope.workspaceId, r.rows) };
          });
          const r = await db.query<ERow>(
            `select ${EXPENSE_COLS} from finance_expenses where workspace_id=$1 and ($2::text is null or search @@ websearch_to_tsquery('simple', $2) or description ilike '%' || $2 || '%' or coalesce(vendor,'') ilike '%' || $2 || '%')
              order by incurred_on desc, created_at desc limit $3`, [scope.workspaceId, q, input.limit]);
          return { kind: "expense", items: r.rows.map(toExpense) };
        },
      }),
      defineOp({
        name: "finance_summary", module: "finance", effect: "read", actors: ["human", "agent"], input: FinanceSummaryInput,
        tool: { description: "Per currency: outstanding and overdue on sent invoices, payments this month, expenses this month; draft and overdue counts." },
        direct: (scope): Promise<FinanceSummary> => snapshot(db, async (s) => {
          const ws = scope.workspaceId;
          const tz = (await s.query<{ timezone: string }>("select timezone from workspaces where id=$1", [ws])).rows[0]?.timezone ?? "UTC";
          const month = (await s.query<{ m: string }>("select to_char((now() at time zone $1)::date, 'YYYY-MM') as m", [tz])).rows[0]!.m;
          const inv = (await s.query<{ currency: string; outstanding: string; overdue: string; overdue_count: number }>(
            `select x.currency, round(sum(x.balance::numeric), 2)::text as outstanding,
                    round(sum(case when x.overdue then x.balance::numeric else 0 end), 2)::text as overdue, count(*) filter (where x.overdue)::int as overdue_count
               from (${INVOICE_SELECT} where i.workspace_id=$1 and i.status='sent') x group by x.currency`, [ws])).rows;
          const paid = (await s.query<{ currency: string; v: string }>(
            `select trim(i.currency) as currency, round(sum(p.amount), 2)::text as v from finance_payments p join finance_invoices i on i.workspace_id=p.workspace_id and i.id=p.invoice_id
              where p.workspace_id=$1 and p.voided_at is null and to_char(p.paid_on, 'YYYY-MM') = $2 group by 1`, [ws, month])).rows;
          const exp = (await s.query<{ currency: string; v: string }>(
            `select trim(currency) as currency, round(sum(amount), 2)::text as v from finance_expenses where workspace_id=$1 and to_char(incurred_on, 'YYYY-MM') = $2 group by 1`, [ws, month])).rows;
          const counts = (await s.query<{ drafts: number; overdue: number }>(
            `select count(*) filter (where x.status='draft')::int as drafts, count(*) filter (where x.overdue)::int as overdue from (${INVOICE_SELECT} where i.workspace_id=$1) x`, [ws])).rows[0]!;
          const currencies = [...new Set([...inv.map((r) => r.currency), ...paid.map((r) => r.currency), ...exp.map((r) => r.currency)])].sort();
          return {
            timezone: tz, month, drafts: counts.drafts, overdueCount: counts.overdue,
            currencies: currencies.map((c) => ({
              currency: c,
              outstanding: money(inv.find((r) => r.currency === c)?.outstanding), overdue: money(inv.find((r) => r.currency === c)?.overdue), overdueCount: inv.find((r) => r.currency === c)?.overdue_count ?? 0,
              paidThisMonth: money(paid.find((r) => r.currency === c)?.v), expensesThisMonth: money(exp.find((r) => r.currency === c)?.v),
            })),
          };
        }),
      }),
    ],
    // Sent, unpaid invoices' due dates for the calendar's dates layer and workspace_dates (spec 2026-12-01 §3.3).
    dated: async (q, ws, from, to) => {
      const r = await q.query<{ ref: string; title: string; date: string; kind: string }>(
        `select 'finance:invoice:'||i.id as ref, 'Invoice '||i.number||coalesce(' · '||i.bill_to,'') as title, to_char(i.due_date,'YYYY-MM-DD') as date, 'invoice_due' as kind
           from finance_invoices i
          where i.workspace_id=$1 and i.status='sent' and i.due_date >= (select ($2::timestamptz at time zone w.timezone)::date from workspaces w where w.id=$1) and i.due_date < (select ($3::timestamptz at time zone w.timezone)::date from workspaces w where w.id=$1)
          order by i.due_date limit 200`, [ws, from, to]);
      return r.rows;
    },
    resolveRef: async (q: Db | Tx, ws, type, id) => {
      if (type === "invoice") {
        // One snapshot for totals, status and payments; inside a write, the caller's transaction already is one (Codex L3).
        const i = "totalCount" in q ? await snapshot(q as Db, (s) => loadInvoice(s, ws, id)) : await loadInvoice(q, ws, id);
        if (!i) return null;
        return { ref: i.ref, title: `${i.number}${i.billTo ? ` · ${i.billTo}` : ""}`, summary: `${i.status}${i.overdue ? " (overdue)" : ""} · ${i.total.amount} ${i.currency}${i.balance.amountValue > 0 && i.status === "sent" ? ` · ${i.balance.amount} due` : ""}`, record: i };
      }
      if (type === "expense") {
        const r = (await q.query<ERow>(`select ${EXPENSE_COLS} from finance_expenses where workspace_id=$1 and id=$2`, [ws, id])).rows[0];
        if (!r) return null;
        const e = toExpense(r);
        return { ref: e.ref, title: e.description, summary: `${e.amount} ${e.currency} · ${e.category} · ${e.incurredOn}`, record: e };
      }
      return null;
    },
    search: async (q, ws, query, limit) => {
      const invs = await q.query<{ id: string; number: string; bill_to: string | null; status: string; updated_at: string }>(
        `select id, number, bill_to, status, updated_at from finance_invoices where workspace_id=$1
           and (search @@ websearch_to_tsquery('simple', $2) or number ilike '%' || $2 || '%' or coalesce(bill_to,'') ilike '%' || $2 || '%')
         order by updated_at desc limit $3`, [ws, query, limit]);
      const exps = await q.query<{ id: string; description: string; vendor: string | null; updated_at: string }>(
        `select id, description, vendor, updated_at from finance_expenses where workspace_id=$1
           and (search @@ websearch_to_tsquery('simple', $2) or description ilike '%' || $2 || '%')
         order by updated_at desc limit $3`, [ws, query, limit]);
      return [
        ...invs.rows.map((r) => ({ ref: `finance:invoice:${r.id}`, title: `${r.number}${r.bill_to ? ` · ${r.bill_to}` : ""}`, snippet: r.status, updatedAt: r.updated_at })),
        ...exps.rows.map((r) => ({ ref: `finance:expense:${r.id}`, title: r.description, snippet: r.vendor, updatedAt: r.updated_at })),
      ].sort((a, b) => Date.parse(String(b.updatedAt)) - Date.parse(String(a.updatedAt))).slice(0, limit);
    },
  };
}

