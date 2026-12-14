import { z } from "zod";
import { EntityRef, ExpectedVersion, IdempotencyKey, type ModuleManifest } from "./core.js";
import { IntegrationCall } from "./integrations.js";

export const inboxManifest: ModuleManifest = {
  id: "inbox",
  title: "Inbox",
  summary: "Cards your agent publishes for you: decisions to make, drafts to approve, finished work to read.",
  dependsOn: [],
  core: true,
  entities: [{ type: "inbox:card", title: "Card" }],
  events: [
    "inbox.card.publish", "inbox.card.deduped", "inbox.card.suppressed", "inbox.card.update", "inbox.card.done", "inbox.card.dismissed",
    "inbox.card.executed", "inbox.card.edit", "inbox.card.approve", "inbox.card.deny", "inbox.card.snooze", "inbox.card.retry",
    "inbox.card.reopen", "inbox.card.sweep", "inbox.card.turn_ended",
  ],
};

/** Card kinds (PRD §8, spec §2). */
export const CardKind = z.enum(["briefing", "draft", "approval", "followup", "commitment", "report", "alert"]);
export type CardKind = z.infer<typeof CardKind>;

export const CardState = z.enum(["open", "snoozed", "executing", "resolved", "archived"]);
export type CardState = z.infer<typeof CardState>;

export const CardResolution = z.enum(["approved", "denied", "done", "dismissed", "expired", "converted", "timeout"]);
export type CardResolution = z.infer<typeof CardResolution>;

export const CardPriority = z.enum(["urgent", "high", "normal", "low"]);
export type CardPriority = z.infer<typeof CardPriority>;

/** dedupe keys: deterministic `<recipe>:<subject-id>` (house rule 2). */
export const CardId = z.string().min(1).max(64);
export const DedupeKey = z.string().min(1).max(200).regex(/^[a-z0-9:_\-./]+$/, "lowercase a-z 0-9 : _ - . / only");

/** One option of a pick-one field: what the agent gets back (`value`), what the person reads, and a time when it is one. */
export const ChoiceOption = z.object({
  value: z.string().min(1).max(200),
  label: z.string().min(1).max(80),
  detail: z.string().max(80).optional(),
  at: z.string().datetime({ offset: true }).optional().describe("When the option is a time (a meeting slot): its start, so Today can draw it on a calendar."),
});
export type ChoiceOption = z.infer<typeof ChoiceOption>;

export const EditableField = z.object({
  name: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  type: z.enum(["text", "markdown", "email_list", "choice"]).default("text"),
  value: z.string().max(20_000),
  options: z.array(ChoiceOption).min(2).max(5).optional()
    .describe("Only for type \"choice\": 2 to 5 options; `value` is the one you recommend. The person picks one and approves, and the approval payload carries their pick."),
}).refine((f) => f.type !== "choice" || (!!f.options && f.options.some((o) => o.value === f.value)), "a choice field needs 2 to 5 options, and its value must be one of them");

export const CardBody = z.object({
  // markdown: rendered without raw HTML. openui: an OpenUI Lang program drawn only with Dayline's components (ADR-031).
  format: z.enum(["markdown", "openui"]).default("markdown"),
  content: z.string().max(40_000),
  missing: z.array(z.string().min(1).max(80)).max(5).optional()
    .describe("What the person must supply before this can go ahead (\"Dana's email address\"). Approve waits until it is empty; republish without it once you have it."),
  editable: z
    .object({
      fields: z.array(EditableField).min(1).max(8),
      channel: z.string().max(40).optional(),
      recipients: z.array(z.string().max(320)).max(50).optional(),
    })
    .optional(),
});

const isWeb = (u: string) => { try { const p = new URL(u).protocol; return p === "https:" || p === "http:"; } catch { return false; } };
/** A card's link: a Dayline record by `ref`, or a web page by `url`, never both (architecture §12.3). */
export const CardLink = z.object({
  ref: EntityRef.optional(),
  url: z.string().url().max(2000).refine(isWeb, "links must be http(s) addresses").optional(),
  title: z.string().max(200).optional(),
  kind: z.string().max(40).default("related"),
}).refine((l) => !l.ref !== !l.url, "a link needs exactly one of ref or url")
  .refine((l) => !l.ref?.startsWith("web:"), "a web address goes in url, not ref")
  .describe("Exactly one of ref (a Dayline record, <module>:<type>:<id>) or url (a web page).");

export const CardActionDecl = z.object({
  id: z.string().min(1).max(40),
  label: z.string().min(1).max(40),
  kind: z.enum(["approve", "open_chat", "open_url", "done"]),
});

export const OnApprove = z.object({
  session: z.enum(["new", "origin"]).default("new"),
  instruction: z.string().min(1).max(4000),
  payload_fields: z.array(z.string().max(64)).max(8).default([]),
});
/**
 * A card's on_approve as stored: the agent's (above), or one Dayline built for an integration call (ADR-063), which
 * Dayline runs itself on approval. Agents can't set `integration` through inbox_publish: the publish schema drops it.
 */
export const CardOnApprove = OnApprove.extend({ integration: IntegrationCall.optional() });
export type CardOnApprove = z.infer<typeof CardOnApprove>;

/** MCP `inbox_publish` input (spec §5.1). */
export const InboxPublishInput = z.object({
  watch_work_id: z.string().min(1).optional(),
  watch_revision: z.number().int().positive().optional(),
  dedupe_key: DedupeKey,
  kind: CardKind,
  title: z.string().min(1).max(80),
  summary: z.string().max(280).optional(),
  body: CardBody.optional(),
  priority: CardPriority.default("normal"),
  due_at: z.string().datetime({ offset: true }).optional(),
  expires_at: z.string().datetime({ offset: true }).optional(),
  links: z.array(CardLink).max(20).default([]),
  actions: z.array(CardActionDecl).max(3).default([]),
  on_approve: OnApprove.optional(),
  source_session_id: z.string().max(200).optional(),
  recipe: z.string().max(80).optional(),
  reopen: z.boolean().default(false),
  idempotency_key: IdempotencyKey.optional(),
});
export type InboxPublishInput = z.infer<typeof InboxPublishInput>;

export const InboxUpdateInput = z
  .object({
    card_id: CardId.optional(),
    dedupe_key: DedupeKey.optional(),
    expected_version: ExpectedVersion.optional(),
    patch: z
      .object({
        title: z.string().min(1).max(80).optional(),
        summary: z.string().max(280).optional(),
        body: CardBody.optional(),
        priority: CardPriority.optional(),
        due_at: z.string().datetime({ offset: true }).nullable().optional(),
        expires_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .optional(),
    resolve: z.enum(["done", "dismissed"]).optional(),
    result: z.object({ summary: z.string().max(2000), links: z.array(CardLink).max(20).default([]) }).optional(),
    idempotency_key: IdempotencyKey.optional(),
  })
  .refine((v) => v.card_id || v.dedupe_key, "card_id or dedupe_key is required");
export type InboxUpdateInput = z.infer<typeof InboxUpdateInput>;

/** MCP `inbox_get` input: one card by id or dedupe key. */
export const InboxGetInput = z.object({ card_id: CardId.optional(), dedupe_key: DedupeKey.optional() })
  .refine((v) => v.card_id || v.dedupe_key, "card_id or dedupe_key is required");
/** MCP `inbox_list` input. */
export const InboxListInput = z.object({ state: z.array(CardState).optional(), kind: z.array(CardKind).optional(), since: z.string().optional(), limit: z.number().int().min(1).max(50).default(20) });

/** A person's action on a card (spec §3). */
export const CardHumanAction = z.object({
  action: z.enum(["approve", "deny", "snooze", "dismiss", "done", "retry", "reopen"]),
  expected_version: ExpectedVersion,
  until: z.string().datetime({ offset: true }).optional(),
  reason: z.string().max(500).optional(),
  confirm_checked: z.boolean().optional(),
  idempotency_key: IdempotencyKey,
});
export type CardHumanAction = z.infer<typeof CardHumanAction>;

/** `inbox_act` input: the card and the person's action on it. Human only, never a tool or generated UI (ADR-019, ADR-031). */
export const InboxActInput = CardHumanAction.extend({ card_id: CardId });
export type InboxActInput = z.infer<typeof InboxActInput>;

/** `inbox_edit_draft` input: new values for a draft's editable fields. Human only. */
export const InboxEditDraftInput = z.object({
  card_id: CardId,
  fields: z.record(z.string(), z.string().max(20_000)),
  expected_version: ExpectedVersion,
  idempotency_key: IdempotencyKey,
});
export type InboxEditDraftInput = z.infer<typeof InboxEditDraftInput>;

export interface Card {
  id: string;
  workspaceId: string;
  kind: CardKind;
  state: CardState;
  resolution: CardResolution | null;
  dismissReason: string | null;
  dedupeKey: string;
  version: number;
  title: string;
  summary: string | null;
  body: z.infer<typeof CardBody> | null;
  priority: CardPriority;
  dueAt: string | null;
  expiresAt: string | null;
  snoozedUntil: string | null;
  resolvedAt: string | null;
  source: Record<string, unknown>;
  onApprove: CardOnApprove | null;
  actions: z.infer<typeof CardActionDecl>[];
  executionOutcome: "pending" | "ok" | "error" | "unknown" | null;
  approvedAt: string | null;
  /** Web pages, stored on the card in the order given (the first is `open_url`'s target), then links to Dayline records. */
  links: ({ url: string; kind: string; title?: string } | { ref: string; kind: string; meta: Record<string, unknown> | null })[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Reports and briefings: when the agent last wrote the card's text (publish, republish or patch); null for other
   * kinds. Unlike updatedAt it does not move on snooze, wake or a person's action, so "As of …" stays true.
   */
  writtenAt: string | null;
}

/** Repeat-suppression windows per kind (spec §2, Codex finding 6). `null` = until event end handled by caller. */
export const SUPPRESSION_DAYS: Record<CardKind, number> = {
  briefing: 1,
  followup: 14,
  draft: 14,
  commitment: 30,
  alert: 1,
  approval: 0,
  report: 1,
};

/** Default expiry per kind when not provided (spec §5.1). Hours. */
export const DEFAULT_EXPIRY_HOURS: Partial<Record<CardKind, number>> = {
  draft: 24 * 7,
  alert: 24 * 3,
  followup: 24 * 7,
  commitment: 24 * 14,
  report: 24 * 7,
  briefing: 24,
};

/** What inbox_publish answers: the card it created or updated, or that a repeat was suppressed. */
export interface InboxPublishResult { ok: true; card_id: string; version: number; created: boolean; suppressed?: boolean }
/** What inbox_update answers. */
export interface InboxUpdateResult { ok: true; card_id: string; version: number; state: CardState }
/** An executing card's approval, which only the runtime reads (ADR-019). */
export interface CardApproval { nonce: string; payload_sha256: string; approved_by: string | null }
/** One card in inbox_list. */
export interface InboxListItem { id: string; kind: CardKind; state: CardState; resolution: CardResolution | null; dismiss_reason: string | null; title: string; dedupe_key: string; updated_at: string }

/** The Inbox's operations: wire input and result (C1). */
export interface InboxOps {
  inbox_publish: { input: z.input<typeof InboxPublishInput>; output: InboxPublishResult };
  inbox_update: { input: z.input<typeof InboxUpdateInput>; output: InboxUpdateResult };
  /** The card, its links limited to what this reader may see; `approval` only for the runtime while executing. */
  inbox_get: { input: z.input<typeof InboxGetInput>; output: Card & { approval?: CardApproval } };
  inbox_list: { input: z.input<typeof InboxListInput>; output: { cards: InboxListItem[] } };
  inbox_act: { input: z.input<typeof InboxActInput>; output: { card: Card } };
  inbox_edit_draft: { input: z.input<typeof InboxEditDraftInput>; output: { card: Card } };
}
