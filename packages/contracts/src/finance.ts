import { z } from "zod";
import { DEFAULT_CURRENCY, ExpectedVersion, IdempotencyKey, LinkInput, type ModuleManifest } from "./core.js";

/**
 * Finance (ADR-044): invoices with lines, payments and a draft → sent → paid lifecycle, and expenses.
 * Native records only: Dayline never sends an invoice or moves money itself. "Mark sent" records that the
 * person sent it; emailing one is an outward action and stays an approval card (ADR-019).
 * Money is numeric(14,2) with an ISO currency, never summed across currencies (as CRM, ADR-041).
 */
export const financeManifest: ModuleManifest = {
  id: "finance",
  title: "Finance",
  summary: "Invoices you issue and get paid on, and the expenses you spend; amounts per currency, never converted.",
  dependsOn: [],
  entities: [{ type: "finance:invoice", title: "Invoice" }, { type: "finance:expense", title: "Expense" }],
  events: [
    "finance.invoice.created", "finance.invoice.updated", "finance.invoice.sent", "finance.invoice.paid",
    "finance.invoice.voided", "finance.invoice.deleted", "finance.payment.recorded", "finance.payment.voided",
    "finance.expense.created", "finance.expense.updated", "finance.expense.deleted",
  ],
  wakeOn: ["finance.invoice.paid"],
};

export const InvoiceStatus = z.enum(["draft", "sent", "paid", "void"]);
export type InvoiceStatus = z.infer<typeof InvoiceStatus>;
/** What can be done to an invoice. */
export const InvoiceAction = z.enum(["edit_details", "edit_lines", "mark_sent", "record_payment", "void", "delete"]);
export type InvoiceAction = z.infer<typeof InvoiceAction>;
/** Why an action isn't open now; `code` is the API error it raises. */
export interface InvoiceBlock { code: "VALIDATION" | "CONFLICT_STATE"; message: string }
/** The facts the lifecycle depends on. */
export interface InvoiceFacts { status: InvoiceStatus; lineCount: number; total: string; livePayments: number }
/**
 * The invoice lifecycle in one place (draft → sent → paid, or void; drafts alone delete). Each action maps to null
 * when it is open, or to why not. The server raises the reason, the UI shows only open actions (with the reason on
 * hover), and every invoice carries its open `actions` for the agent.
 */
export function invoiceLifecycle(f: InvoiceFacts): Record<InvoiceAction, InvoiceBlock | null> {
  const draftOnly: InvoiceBlock = { code: "CONFLICT_STATE", message: "lines, currency and tax change only while the invoice is a draft" };
  return {
    edit_details: f.status === "void" ? { code: "CONFLICT_STATE", message: "a void invoice can't change" } : null,
    edit_lines: f.status === "draft" ? null : draftOnly,
    mark_sent: f.status !== "draft" ? { code: "CONFLICT_STATE", message: `the invoice is already ${f.status}` }
      : f.lineCount === 0 ? { code: "VALIDATION", message: "add at least one line before marking it sent" }
      : f.total === "0.00" ? { code: "VALIDATION", message: "an invoice for 0.00 can't be sent; add an amount, or delete the draft" }
      : null,
    record_payment: f.status === "draft" ? { code: "VALIDATION", message: "mark the invoice sent before recording a payment" }
      : f.status !== "sent" ? { code: "CONFLICT_STATE", message: `the invoice is ${f.status}` } : null,
    void: f.status === "paid" ? { code: "CONFLICT_STATE", message: "a paid invoice can't be voided" }
      : f.status !== "sent" ? { code: "CONFLICT_STATE", message: `only a sent invoice can be voided (this one is ${f.status})` }
      : f.livePayments > 0 ? { code: "CONFLICT_STATE", message: "void its payments first: an invoice with payments on it can't be voided" }
      : null,
    delete: f.status === "draft" ? null : { code: "CONFLICT_STATE", message: "only a draft can be deleted; void a sent invoice instead" },
  };
}
/** Actions only a person takes (deleting a draft); the lifecycle still governs them, the agent never gets them. */
export const PERSON_ONLY_INVOICE_ACTIONS: readonly InvoiceAction[] = ["delete"];
/** The actions an agent can take now, in a stable order (what each invoice's `actions` lists). */
export const openInvoiceActions = (f: InvoiceFacts): InvoiceAction[] =>
  (Object.entries(invoiceLifecycle(f)) as [InvoiceAction, InvoiceBlock | null][]).filter(([a, b]) => !b && !PERSON_ONLY_INVOICE_ACTIONS.includes(a)).map(([a]) => a);

export const ExpenseCategory = z.enum(["software", "hardware", "subcontractor", "travel", "office", "other"]);
export type ExpenseCategory = z.infer<typeof ExpenseCategory>;

/** An exact decimal string and its number, for display and charts. */
export interface Amount { amount: string; amountValue: number }
export interface InvoiceLine { id: string; description: string; quantity: string; unitPrice: string; lineTotal: string; position: number }
/** A voided payment stays on the invoice with its reason and no longer counts (ADR-044). */
export interface Payment { id: string; amount: string; amountValue: number; paidOn: string; method: string | null; note: string | null; voidedAt: string | null; voidReason: string | null }
export interface Invoice {
  id: string; ref: string; number: string; status: InvoiceStatus; billTo: string | null;
  issueDate: string | null; dueDate: string | null; currency: string; taxRate: string; notes: string | null;
  sentAt: string | null; paidAt: string | null; voidedAt: string | null;
  version: number; createdBy: string; createdAt: string; updatedAt: string;
  subtotal: Amount; tax: Amount; total: Amount; paid: Amount; balance: Amount;
  /** Sent, unpaid and past its due date in the workspace's time zone. */
  overdue: boolean;
  /** What the agent can do to it now (invoiceLifecycle, without person-only actions); anything else is refused with its reason. */
  actions: InvoiceAction[];
  lines: InvoiceLine[]; payments: Payment[];
}
export interface Expense {
  id: string; ref: string; description: string; category: ExpenseCategory; vendor: string | null;
  amount: string; amountValue: number; currency: string; incurredOn: string; billable: boolean;
  invoiceId: string | null; notes: string | null; version: number; createdBy: string; createdAt: string; updatedAt: string;
}
export interface FinanceSummary {
  timezone: string;
  month: string;
  /** Per currency: sent and unpaid; of that, past due; payments received this month; expenses this month. */
  currencies: { currency: string; outstanding: Amount; overdue: Amount; /** Overdue invoices in this currency. */ overdueCount: number; paidThisMonth: Amount; expensesThisMonth: Amount }[];
  drafts: number;
  overdueCount: number;
}

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD");
const Money = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "amount must be a decimal with at most 2 decimal places");
const Currency = z.string().trim().transform((s) => s.toUpperCase()).pipe(z.string().regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO code"));
const TaxRate = z.string().trim().regex(/^0(\.\d{1,4})?$/, "tax_rate is a fraction below 1, e.g. 0.13");
const Line = z.object({
  description: z.string().trim().min(1).max(500),
  quantity: z.string().trim().regex(/^\d{1,10}(\.\d{1,2})?$/, "quantity is a decimal").default("1"),
  unit_price: Money,
});

export const InvoiceCreateInput = z.object({
  bill_to: z.string().trim().max(500).nullable().optional(),
  currency: Currency.default(DEFAULT_CURRENCY),
  issue_date: IsoDate.nullable().optional(),
  due_date: IsoDate.nullable().optional(),
  tax_rate: TaxRate.optional(),
  notes: z.string().max(20_000).nullable().optional(),
  lines: z.array(Line).max(100).default([]),
  links: z.array(LinkInput).max(10).optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const InvoiceUpdateInput = z.object({
  invoice_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  bill_to: z.string().trim().max(500).nullable().optional(),
  currency: Currency.optional(),
  issue_date: IsoDate.nullable().optional(),
  due_date: IsoDate.nullable().optional(),
  tax_rate: TaxRate.optional(),
  notes: z.string().max(20_000).nullable().optional(),
  /** Replaces every line; only while the invoice is a draft. */
  lines: z.array(Line).max(100).optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const InvoiceStatusInput = z.object({
  invoice_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  /** mark_sent records that the person sent it (Dayline sends nothing); void cancels a sent invoice. */
  action: z.enum(["mark_sent", "void"]),
  idempotency_key: IdempotencyKey.optional(),
});
export const InvoiceDeleteInput = z.object({ invoice_id: z.string().min(1).max(64), expected_version: ExpectedVersion, idempotency_key: IdempotencyKey.optional() });
export const PaymentRecordInput = z.object({
  invoice_id: z.string().min(1).max(64),
  amount: Money,
  paid_on: IsoDate,
  method: z.string().trim().max(60).nullable().optional(),
  note: z.string().max(2000).nullable().optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const PaymentVoidInput = z.object({ payment_id: z.string().min(1).max(64), reason: z.string().trim().min(1).max(500), idempotency_key: IdempotencyKey.optional() });
export const ExpenseCreateInput = z.object({
  description: z.string().trim().min(1).max(500),
  category: ExpenseCategory.default("other"),
  vendor: z.string().trim().max(200).nullable().optional(),
  amount: Money,
  currency: Currency.default(DEFAULT_CURRENCY),
  incurred_on: IsoDate,
  billable: z.boolean().optional(),
  notes: z.string().max(20_000).nullable().optional(),
  links: z.array(LinkInput).max(10).optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const ExpenseUpdateInput = z.object({
  expense_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  description: z.string().trim().min(1).max(500).optional(),
  category: ExpenseCategory.optional(),
  vendor: z.string().trim().max(200).nullable().optional(),
  amount: Money.optional(),
  currency: Currency.optional(),
  incurred_on: IsoDate.optional(),
  billable: z.boolean().optional(),
  invoice_id: z.string().min(1).max(64).nullable().optional(),
  notes: z.string().max(20_000).nullable().optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const ExpenseDeleteInput = z.object({ expense_id: z.string().min(1).max(64), expected_version: ExpectedVersion, idempotency_key: IdempotencyKey.optional() });
export const FinanceListInput = z.object({
  kind: z.enum(["invoice", "expense"]),
  status: InvoiceStatus.optional(),
  overdue: z.boolean().optional(),
  query: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const FinanceSummaryInput = z.object({});

/** finance_list: invoices or expenses, as the `kind` asked for. */
export type FinanceListResult = { kind: "invoice"; items: Invoice[] } | { kind: "expense"; items: Expense[] };

/** Finance's operations: wire input and result (C1). A delete answers with the deleted record's ref. */
export interface FinanceOps {
  finance_invoice_create: { input: z.input<typeof InvoiceCreateInput>; output: { invoice: Invoice } };
  finance_invoice_update: { input: z.input<typeof InvoiceUpdateInput>; output: { invoice: Invoice } };
  finance_invoice_status: { input: z.input<typeof InvoiceStatusInput>; output: { invoice: Invoice } };
  finance_invoice_delete: { input: z.input<typeof InvoiceDeleteInput>; output: { deleted: string } };
  finance_payment_record: { input: z.input<typeof PaymentRecordInput>; output: { invoice: Invoice } };
  finance_payment_void: { input: z.input<typeof PaymentVoidInput>; output: { invoice: Invoice } };
  finance_expense_create: { input: z.input<typeof ExpenseCreateInput>; output: { expense: Expense } };
  finance_expense_update: { input: z.input<typeof ExpenseUpdateInput>; output: { expense: Expense } };
  finance_expense_delete: { input: z.input<typeof ExpenseDeleteInput>; output: { deleted: string } };
  finance_list: { input: z.input<typeof FinanceListInput>; output: FinanceListResult };
  finance_summary: { input: z.input<typeof FinanceSummaryInput>; output: FinanceSummary };
}
