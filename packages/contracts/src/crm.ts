import { z } from "zod";
import { EntityRef, ExpectedVersion, IdempotencyKey, LinkInput, RecordTag, type ModuleManifest } from "./core.js";

/**
 * CRM (M9; ADR-041): people, companies and deals on the shared module contract.
 * Relations inside the module are typed columns; cross-module relations (tasks, notes, cards, events)
 * live in entity_links. A follow-up is a task linked to the record (ADR-029).
 */
export const crmManifest: ModuleManifest = {
  id: "crm",
  title: "CRM",
  summary: "People, companies and deals in your pipeline, linked to tasks, notes, cards and meetings.",
  dependsOn: [],
  entities: [
    { type: "crm:person", title: "Person" },
    { type: "crm:company", title: "Company" },
    { type: "crm:deal", title: "Deal" },
  ],
  events: [
    "crm.person.created", "crm.person.updated", "crm.person.deleted", "crm.person.restored",
    "crm.company.created", "crm.company.updated", "crm.company.deleted", "crm.company.restored",
    "crm.deal.created", "crm.deal.updated", "crm.deal.deleted", "crm.deal.restored",
    "crm.deal.stage_changed",
    "crm.activity.logged", "crm.activity.deleted",
  ],
  wakeOn: ["crm.deal.stage_changed", "crm.person.created"],
};

export const DealStage = z.enum(["lead", "qualified", "proposal", "negotiation", "won", "lost"]);
export type DealStage = z.infer<typeof DealStage>;
export const OPEN_DEAL_STAGES = ["lead", "qualified", "proposal", "negotiation"] as const;
export type OpenDealStage = (typeof OPEN_DEAL_STAGES)[number];

/** Why a deal closed (spec 2026-12-01 §3.1, K1): the first six read as lost reasons, the next four as won reasons. */
export const CloseReason = z.enum(["price", "timing", "competitor", "no_budget", "no_decision", "not_a_fit", "fit", "value", "relationship", "referral", "other"]);
export type CloseReason = z.infer<typeof CloseReason>;
export const LOST_REASONS = ["price", "timing", "competitor", "no_budget", "no_decision", "not_a_fit", "other"] as const satisfies readonly CloseReason[];
export const WON_REASONS = ["fit", "value", "relationship", "referral", "other"] as const satisfies readonly CloseReason[];
/** A conversation that already happened (K7). */
export const ActivityKind = z.enum(["call", "meeting", "email", "note"]);
export type ActivityKind = z.infer<typeof ActivityKind>;
/** How recently a person or company was in touch, read from logged activities only (K8). */
export type Engagement = "active" | "cooling" | "quiet" | "none";
/** Fixed stage odds for the weighted pipeline value (K4, D9): the UI and the agent read the same numbers. */
export const STAGE_PROBABILITY: Record<OpenDealStage, number> = { lead: 0.1, qualified: 0.35, proposal: 0.7, negotiation: 0.85 };

/** One logged conversation on a person, company or deal. */
export interface CrmActivity {
  id: string; kind: ActivityKind; direction: "in" | "out" | null; occurredAt: string; summary: string;
  personId: string | null; companyId: string | null; dealId: string | null; createdBy: string; createdAt: string;
}

export interface Money {
  currency: string;
  amount: string;
  amountValue: number;
}

export interface CrmNextStep {
  ref: string;
  title: string;
  dueAt: string | null;
  dueAllDay: boolean;
  version: number;
}

export interface Company {
  id: string;
  ref: string;
  name: string;
  domain: string | null;
  notes: string | null;
  tags: string[];
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  nextStep: CrmNextStep | null;
  lastActivityAt: string;
  openDeals: number;
  openValue: Money[];
  /** The last logged activity with its people or on its deals. */
  lastTouchAt: string | null;
  engagement: Engagement;
  /** Derived from its deals: a customer has won one, a prospect has an open one. */
  relationship: "prospect" | "customer" | null;
}

export interface Person {
  id: string;
  ref: string;
  name: string;
  email: string | null;
  phone: string | null;
  jobTitle: string | null;
  companyId: string | null;
  companyName: string | null;
  companyDeleted: boolean;
  notes: string | null;
  tags: string[];
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  nextStep: CrmNextStep | null;
  lastActivityAt: string;
  /** Keep in touch every so many days (off when null). */
  keepInTouchDays: number | null;
  lastTouchAt: string | null;
  touches90d: number;
  engagement: Engagement;
  /** The date a touch is due by when keep in touch is on (YYYY-MM-DD, workspace time zone). */
  keepInTouchDue: string | null;
}

export interface Deal {
  id: string;
  ref: string;
  title: string;
  stage: DealStage;
  amount: string | null;
  amountValue: number | null;
  currency: string | null;
  expectedClose: string | null;
  closedAt: string | null;
  companyId: string | null;
  companyName: string | null;
  companyDeleted: boolean;
  personId: string | null;
  personName: string | null;
  personDeleted: boolean;
  notes: string | null;
  tags: string[];
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  nextStep: CrmNextStep | null;
  lastActivityAt: string;
  closeReason: CloseReason | null;
  closeNote: string | null;
  source: string | null;
  /** Whole days since the deal entered its stage. */
  daysInStage: number;
  /** Who sent this deal: a person or company linked with kind "referred_by". */
  referredBy: { ref: string; title: string } | null;
}

export interface CrmTimelineVia {
  ref: string;
  title: string;
  kind: string;
}

export interface CrmTimelineItem {
  ref: string;
  type: string;
  title: string;
  summary: string | null;
  at: string;
  via: CrmTimelineVia[];
  status?: "open" | "done" | "cancelled";
  dueAt?: string | null;
  completedAt?: string | null;
  externalRef?: string | null;
  state?: string;
  updatedAt?: string;
  version?: number;
  start?: string;
  url?: string;
  /** A logged activity (type "crm:activity"): its kind and direction; `ref` is crm:activity:<id>. */
  activityKind?: ActivityKind;
  direction?: "in" | "out" | null;
}

export interface CrmPipelineStage {
  stage: OpenDealStage;
  count: number;
  totals: Money[];
  /** The totals at the stage's fixed odds (STAGE_PROBABILITY), per currency. */
  weighted: Money[];
  /** Average whole days the stage's open deals have sat in it; null when it has none. */
  avgDays: number | null;
}

export interface CrmPipelineClosingDeal {
  id: string;
  ref: string;
  title: string;
  stage: OpenDealStage;
  amount: string | null;
  amountValue: number | null;
  currency: string | null;
  expectedClose: string;
  companyId: string | null;
  companyName: string | null;
  companyDeleted: boolean;
  nextStep: CrmNextStep | null;
}

export interface CrmPipelineResult {
  timezone: string;
  stages: CrmPipelineStage[];
  /** One value per open stage (in `stages` order) for each currency, for a chart with one series per currency. */
  series: { currency: string; values: number[] }[];
  /** Open value per currency, never converted or summed across currencies. */
  openTotals: Money[];
  wonThisMonth: {
    month: string;
    count: number;
    totals: Money[];
  };
  noNextStepCount?: number;
  closingSoon: CrmPipelineClosingDeal[];
  /** Open value at the stages' fixed odds, per currency. */
  weightedTotals: Money[];
  /** Won over won plus lost, closed in the last `periodDays`; null when nothing closed. */
  winRate: { won: number; lost: number; rate: number | null; percent: number | null };
  reasons: { won: { reason: CloseReason; count: number }[]; lost: { reason: CloseReason; count: number }[] };
  periodDays: number;
}

/** One row that needs a look: the record, its title and one plain reason. */
export interface CrmAttentionRow { ref: string; title: string; reason: string }
/** crm_attention (K6, K17): everything in the CRM that needs a look, up to 10 of each. */
export interface CrmAttentionResult {
  noNextStep: CrmAttentionRow[]; nextStepOverdue: CrmAttentionRow[]; stale: CrmAttentionRow[]; closeDatePassed: CrmAttentionRow[];
  closedNoReason: CrmAttentionRow[]; wonNoProject: CrmAttentionRow[]; keepInTouchDue: CrmAttentionRow[]; goneQuiet: CrmAttentionRow[];
}

// ---- Inputs

const AmountString = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "amount must be a decimal string with at most 2 decimal places");
const CurrencyCode = z.string().trim().transform((s) => s.toUpperCase()).pipe(z.string().regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO code"));
const isValidIsoDate = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD").refine(isValidIsoDate, "invalid calendar date");

export const CrmCompanyCreateInput = z.object({
  name: z.string().trim().min(1).max(200),
  domain: z.string().trim().min(1).max(255).nullable().optional(),
  notes: z.string().max(20_000).nullable().optional(),
  tags: z.array(RecordTag).max(20).optional(),
  links: z.array(LinkInput).max(10).optional(),
  idempotency_key: IdempotencyKey.optional(),
});

export const CrmCompanyUpdateInput = z.object({
  company_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  name: z.string().trim().min(1).max(200).optional(),
  domain: z.string().trim().min(1).max(255).nullable().optional(),
  notes: z.string().max(20_000).nullable().optional(),
  tags: z.array(RecordTag).max(20).optional(),
  idempotency_key: IdempotencyKey.optional(),
});

export const CrmPersonCreateInput = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().email().max(320).nullable().optional(),
  phone: z.string().trim().min(1).max(60).nullable().optional(),
  job_title: z.string().trim().min(1).max(120).nullable().optional(),
  company_id: z.string().min(1).max(64).nullable().optional(),
  company_name: z.string().trim().min(1).max(200).optional(),
  notes: z.string().max(20_000).nullable().optional(),
  tags: z.array(RecordTag).max(20).optional(),
  links: z.array(LinkInput).max(10).optional(),
  idempotency_key: IdempotencyKey.optional(),
}).refine((v) => !(v.company_id && v.company_name), { message: "give company_id or company_name, not both" });

export const CrmPersonUpdateInput = z.object({
  person_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  name: z.string().trim().min(1).max(200).optional(),
  email: z.string().trim().email().max(320).nullable().optional(),
  phone: z.string().trim().min(1).max(60).nullable().optional(),
  job_title: z.string().trim().min(1).max(120).nullable().optional(),
  company_id: z.string().min(1).max(64).nullable().optional(),
  company_name: z.string().trim().min(1).max(200).optional(),
  notes: z.string().max(20_000).nullable().optional(),
  tags: z.array(RecordTag).max(20).optional(),
  /** Keep in touch every so many days (7 to 365); null turns it off. */
  keep_in_touch_days: z.number().int().min(7).max(365).nullable().optional(),
  idempotency_key: IdempotencyKey.optional(),
}).refine((v) => !(v.company_id && v.company_name), { message: "give company_id or company_name, not both" });

export const CrmDealCreateInput = z.object({
  title: z.string().trim().min(1).max(200),
  stage: DealStage.default("lead"),
  amount: AmountString.nullable().optional(),
  currency: CurrencyCode.nullable().optional(),
  expected_close: IsoDate.nullable().optional(),
  company_id: z.string().min(1).max(64).nullable().optional(),
  company_name: z.string().trim().min(1).max(200).optional(),
  person_id: z.string().min(1).max(64).nullable().optional(),
  notes: z.string().max(20_000).nullable().optional(),
  tags: z.array(RecordTag).max(20).optional(),
  /** Why it closed; null clears it. Kept only on a won or lost deal. */
  close_reason: CloseReason.nullable().optional(),
  close_note: z.string().trim().max(2000).nullable().optional(),
  /** Where it came from, as short text ("Referral", "Website", "Conference"). */
  source: z.string().trim().min(1).max(80).nullable().optional(),
  links: z.array(LinkInput).max(10).optional(),
  idempotency_key: IdempotencyKey.optional(),
})
  .refine((v) => !(v.company_id && v.company_name), { message: "give company_id or company_name, not both" })
  // An amount without a currency is in USD (founder, 2026-11-30); a currency without an amount means nothing.
  .refine((v) => !(v.amount == null && v.currency != null), { message: "a currency needs an amount" });

export const CrmDealUpdateInput = z.object({
  deal_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  title: z.string().trim().min(1).max(200).optional(),
  stage: DealStage.optional(),
  amount: AmountString.nullable().optional(),
  currency: CurrencyCode.nullable().optional(),
  expected_close: IsoDate.nullable().optional(),
  company_id: z.string().min(1).max(64).nullable().optional(),
  company_name: z.string().trim().min(1).max(200).optional(),
  person_id: z.string().min(1).max(64).nullable().optional(),
  notes: z.string().max(20_000).nullable().optional(),
  tags: z.array(RecordTag).max(20).optional(),
  /** Why it closed; null clears it. Kept only on a won or lost deal. */
  close_reason: CloseReason.nullable().optional(),
  close_note: z.string().trim().max(2000).nullable().optional(),
  /** Where it came from, as short text ("Referral", "Website", "Conference"). */
  source: z.string().trim().min(1).max(80).nullable().optional(),
  idempotency_key: IdempotencyKey.optional(),
}).refine((v) => !(v.company_id && v.company_name), { message: "give company_id or company_name, not both" });

export const CrmListInput = z.object({
  kind: z.enum(["person", "company", "deal"]),
  query: z.string().trim().max(200).optional(),
  company_id: z.string().min(1).max(64).optional(),
  stage: DealStage.optional(),
  stale_days: z.number().int().min(1).max(3650).optional(),
  /** People and companies by engagement. */
  engagement: z.enum(["active", "cooling", "quiet", "none"]).optional(),
  /** People whose keep-in-touch date has come. */
  keep_in_touch_due: z.boolean().optional(),
  close_reason: CloseReason.optional(),
  source: z.string().trim().min(1).max(80).optional(),
  in_trash: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const CrmTimelineInput = z.object({
  ref: EntityRef,
});

export const CrmPipelineInput = z.object({ period_days: z.number().int().min(7).max(730).default(90) });
export const CrmLogActivityInput = z.object({
  /** The person, company or deal it was with; a deal's person and company are filled in from the deal. */
  about: EntityRef,
  kind: ActivityKind,
  summary: z.string().trim().min(1).max(2000),
  occurred_at: z.string().datetime({ offset: true }).optional(),
  direction: z.enum(["in", "out"]).nullable().optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const CrmActivityDeleteInput = z.object({ activity_id: z.string().min(1).max(64), idempotency_key: IdempotencyKey.optional() });
export const CrmAttentionInput = z.object({});
export const CrmMatchEmailsInput = z.object({ emails: z.array(z.string().trim().email().max(320)).min(1).max(50) });
/** crm_match_emails: per email, the person with it, else the company whose domain it is on, else nothing. */
export interface CrmEmailMatch { email: string; match: { ref: string; title: string; kind: "person" | "company" } | null }

export const CrmDeleteInput = z.object({
  ref: EntityRef,
  expected_version: ExpectedVersion,
  idempotency_key: IdempotencyKey.optional(),
});

export const CrmRestoreInput = z.object({
  ref: EntityRef,
  expected_version: ExpectedVersion,
  idempotency_key: IdempotencyKey.optional(),
});

/** crm_list: people, companies or deals, as the `kind` asked for. */
export type CrmListResult = { kind: "company"; items: Company[] } | { kind: "person"; items: Person[] } | { kind: "deal"; items: Deal[] };
/** crm_delete and crm_restore: the record by ref, and which kind it is. */
export interface CrmRecordResult { ref: string; kind: "person" | "company" | "deal"; record: Person | Company | Deal }
/** crm_timeline: what is linked to a record, newest first. */
export interface CrmTimelineResult { ref: string; items: CrmTimelineItem[] }

/** CRM's operations: wire input and result (C1). A write's record carries no task data (`nextStep: null`). */
export interface CrmOps {
  crm_company_create: { input: z.input<typeof CrmCompanyCreateInput>; output: { company: Company } };
  crm_company_update: { input: z.input<typeof CrmCompanyUpdateInput>; output: { company: Company } };
  crm_person_create: { input: z.input<typeof CrmPersonCreateInput>; output: { person: Person } };
  crm_person_update: { input: z.input<typeof CrmPersonUpdateInput>; output: { person: Person } };
  crm_deal_create: { input: z.input<typeof CrmDealCreateInput>; output: { deal: Deal } };
  crm_deal_update: { input: z.input<typeof CrmDealUpdateInput>; output: { deal: Deal } };
  crm_delete: { input: z.input<typeof CrmDeleteInput>; output: CrmRecordResult };
  crm_restore: { input: z.input<typeof CrmRestoreInput>; output: CrmRecordResult };
  crm_list: { input: z.input<typeof CrmListInput>; output: CrmListResult };
  crm_timeline: { input: z.input<typeof CrmTimelineInput>; output: CrmTimelineResult };
  crm_pipeline: { input: z.input<typeof CrmPipelineInput>; output: CrmPipelineResult };
  crm_log_activity: { input: z.input<typeof CrmLogActivityInput>; output: { activity: CrmActivity } };
  crm_activity_delete: { input: z.input<typeof CrmActivityDeleteInput>; output: { ok: true; removed: boolean; activity?: { about: string; kind: ActivityKind; direction: "in" | "out" | null; occurredAt: string; summary: string } } };
  crm_attention: { input: z.input<typeof CrmAttentionInput>; output: CrmAttentionResult };
  crm_match_emails: { input: z.input<typeof CrmMatchEmailsInput>; output: { matches: CrmEmailMatch[] } };
}
