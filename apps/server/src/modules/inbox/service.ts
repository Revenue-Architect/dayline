import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  CardPriority, DEFAULT_EXPIRY_HOURS, SUPPRESSION_DAYS,
  type Card, type CardOnApprove, type InboxActInput, type InboxEditDraftInput, type InboxPublishInput, type InboxPublishResult, type InboxUpdateInput, type InboxUpdateResult,
} from "@dayline/contracts";
import type { Db, Tx } from "../../db/pool.js";
import { withTx } from "../../db/pool.js";
import { AppError } from "../../core/errors.js";
import { newId } from "../../core/ids.js";
import { recordAction } from "../../core/actions.js";
import { canonicalJson } from "../../core/idempotency.js";
import type { WorkspaceScope } from "../../core/workspace.js";
import type { OpChange } from "../../core/operations.js";
import { programProblems, type OpEffect } from "../../core/genui.js";

/** Notified after every committed card change (realtime SSE, push). */
export type CardListener = (card: Card) => void;

/** Called when a card enters `executing` (proposal dispatch, spec §6.2). Wired to the runtime in M2/M3. */
export type ProposalDispatcher = (card: Card) => Promise<void>;

/** What a card write gives its operation (ADR-027): the result, the log rows, and the live update once committed. */
interface CardWrite<R> { result: R; changes: OpChange[]; afterCommit?: () => Promise<void> }

const LIVE = ["open", "snoozed", "executing"] as const;
/** Every card log row names its card by full ref, like every other module's. */
const cardRef = (id: string) => `inbox:card:${id}`;
type WebLink = { url: string; kind: string; title?: string };

interface CardRow {
  workspace_id: string; id: string; kind: Card["kind"]; state: Card["state"]; resolution: Card["resolution"];
  dismiss_reason: string | null; dedupe_key: string; version: number; title: string; summary: string | null;
  body: Card["body"]; priority: Card["priority"]; due_at: string | null; expires_at: string | null;
  snoozed_until: string | null; resolved_at: string | null; source: Record<string, unknown>;
  on_approve: Card["onApprove"]; actions: Card["actions"]; execution_outcome: Card["executionOutcome"];
  approved_at: string | null; created_by: string; created_at: string; updated_at: string;
  approval_nonce: Buffer | null; payload_sha256: Buffer | null; approved_by: string | null;
  execution_started_at: string | null; execution_turn_ref: string | null; web_links: WebLink[];
}

/**
 * Runs inside the card's transaction when a commitment is tracked (ADR-029: "Track it" creates a task); returns the
 * changes it wrote, each naming its own module.
 */
export type CommitmentTracker = (tx: Tx, scope: WorkspaceScope, card: Card) => Promise<OpChange[]>;

/** An OpenUI card body must parse completely against Dayline's library, and keep a plain-text summary (ADR-031). */
function checkOpenUi(program: string, summary: string | null | undefined, known: ((op: string) => boolean) | null, effect: OpEffect | null) {
  const problems = programProblems(program, known, effect);
  // Every card keeps a plain-text form for clients that can't render the block (ADR-031).
  if (!summary?.trim()) problems.push("a card with an openui body needs a plain-text summary");
  if (problems.length) throw new AppError("VALIDATION", `body.content is not a valid Dayline OpenUI program. Fix these and publish again, or use format "markdown":\n- ${problems.slice(0, 10).join("\n- ")}`, { problems });
}

/**
 * The approval hash (ADR-019): the instruction and the payload, plus the integration call when Dayline runs it
 * itself (ADR-063), so what runs is exactly what the person approved.
 */
function approvalSha(row: Pick<CardRow, "on_approve" | "body">): Buffer {
  const payload = Object.fromEntries((row.body?.editable?.fields ?? []).map((f) => [f.name, f.value]));
  const integration = row.on_approve?.integration;
  return createHash("sha256").update(canonicalJson(integration ? { instruction: row.on_approve!.instruction, payload, integration } : { instruction: row.on_approve!.instruction, payload })).digest();
}

type Editable = NonNullable<NonNullable<InboxPublishInput["body"]>["editable"]>;
/** A person's values on the agent's newest fields. A choice they made stays only while it is still offered. */
function keepValues(kept: Editable, next?: Editable): Editable {
  if (!next) return kept;
  const was = new Map(kept.fields.map((f) => [f.name, f.value]));
  return { ...next, fields: next.fields.map((f) => {
    const v = was.get(f.name);
    return v === undefined || (f.type === "choice" && !f.options?.some((o) => o.value === v)) ? f : { ...f, value: v };
  }) };
}

export class InboxService {
  private listeners = new Set<CardListener>();
  private tracker: CommitmentTracker | null = null;
  /** Set by the platform: whether a generated ActionButton's operation exists and generated UI may run it for a person. */
  buttonOperations: ((op: string) => boolean) | null = null;
  /** Set by the platform: what an operation generated UI may run does, for Query and Mutation checks (null: no such operation). */
  operationEffect: OpEffect | null = null;
  constructor(private db: Db, private dispatch: ProposalDispatcher = async () => {}) {}

  onChange(l: CardListener): () => void { this.listeners.add(l); return () => this.listeners.delete(l); }
  setDispatcher(d: ProposalDispatcher) { this.dispatch = d; }
  /** Set by the platform: "Track it" on a commitment creates a task linked to the card (ADR-029). */
  setTracker(t: CommitmentTracker) { this.tracker = t; }
  refreshWatch: (ws: string, workId?: string, cardId?: string) => Promise<void> = async () => {};
  async refreshCard(ws: string, id: string) {
    const card = await this.get(ws, { cardId: id });
    if (card) this.emit(card);
  }
  private emit(c: Card) { for (const l of this.listeners) { try { l(c); } catch { /* listener errors never break writes */ } } }

  // ------------------------------------------------------------------ publish (agent, MCP: inbox_publish)

  /** Runs inside the `inbox_publish` operation's transaction; the runner reserves the idempotency key and logs the changes. */
  async publish(tx: Tx, scope: WorkspaceScope, input: InboxPublishInput & { on_approve?: CardOnApprove }): Promise<CardWrite<InboxPublishResult>> {
    if (input.watch_work_id || input.watch_revision) {
      const valid = await tx.query(`select 1 from watches w join watch_work p on p.workspace_id=w.workspace_id and p.watch_id=w.id
        where w.workspace_id=$1 and p.id=$2 and w.state='active' and w.revision=p.revision and w.revision=$3 and p.status='running' for update of w`,
        [scope.workspaceId, input.watch_work_id, input.watch_revision]);
      if (!valid.rowCount) throw new AppError("CONFLICT_STATE", "The watch changed. Read workspace_pending again.");
    }
    const write = await this.publishCard(tx, scope, input);
    if (input.watch_work_id && !write.result.suppressed) {
      await tx.query("update cards set watch_work_id=$3,watch_revision=$4 where workspace_id=$1 and id=$2",
        [scope.workspaceId, write.result.card_id, input.watch_work_id, input.watch_revision]);
    }
    return write;
  }

  private async publishCard(tx: Tx, scope: WorkspaceScope, input: InboxPublishInput & { on_approve?: CardOnApprove }): Promise<CardWrite<InboxPublishResult>> {
    if (input.body?.format === "openui") checkOpenUi(input.body.content, input.summary, this.buttonOperations, this.operationEffect);
    // Serialise all writers of one dedupe key (equivalent to the spec's ON CONFLICT upsert, plus human-edit and suppression rules).
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${scope.workspaceId}|${input.dedupe_key}`]);
    // Lock the live card before the human-edit check, so a person's edit or approval can't land between the check and the write.
    const live = await this.selectLive(tx, scope.workspaceId, input.dedupe_key, true);
    // Web links live on the card, in the order given (architecture §12.3); record links go to entity_links.
    // A repeated url and kind is kept once, the first, as entity_links' key did before (the first url is open_url's target).
    const webLinks = JSON.stringify(input.links.flatMap((l, i): WebLink[] => (l.url && input.links.findIndex((o) => o.url === l.url && o.kind === l.kind) === i ? [{ url: l.url, kind: l.kind, ...(l.title ? { title: l.title } : {}) }] : [])));

    if (live?.state === "executing") {
      throw new AppError("CONFLICT_STATE", "the live card for this dedupe_key is executing an approved action; it cannot change now", { card_id: live.id });
    }
    // A card Dayline built for an integration call shows exactly what runs (ADR-063): only integrations_propose rewrites it.
    if (live?.on_approve?.integration && !input.on_approve?.integration) {
      throw new AppError("CONFLICT_STATE", "this card holds an integration call; call integrations_propose again to change it", { card_id: live.id });
    }
    // An integration call that failed or may have run waits for the person's Retry or Mark done on that same call:
    // a new call can't take its place under the open Retry (Codex review, 2026-12-03).
    const integration = !!input.on_approve?.integration;
    if (integration && live && (live.execution_outcome === "error" || live.execution_outcome === "unknown")) {
      throw new AppError("CONFLICT_STATE", "the last attempt of this call failed or may have run; the person must Retry or Mark done before it can change", { card_id: live.id });
    }
    if (live) {
      const keepEdits = await this.humanEditedSinceLastPublish(tx, live);
      // A new integration call brings its own fields: a person's values carry over only into fields it still has.
      const body = keepEdits && live.body?.editable && input.body && (!integration || input.body.editable)
        ? { ...input.body, editable: keepValues(live.body.editable, input.body.editable) }
        : (input.body ?? live.body);
      const escalate = live.state === "snoozed" && input.priority === "urgent";
      const r = await tx.query<CardRow>(
        `update cards set title=$3, summary=$4, body=$5, priority=$6, due_at=$7, expires_at=coalesce($8, expires_at),
           actions=$9, on_approve=$10, web_links=$12, kind=coalesce($13::card_kind, kind), version=version+1, updated_at=now(),
           state = case when $11 then 'open'::card_state else state end,
           snoozed_until = case when $11 then null else snoozed_until end
         where workspace_id=$1 and id=$2 and state in ('open','snoozed') returning *`,
        [scope.workspaceId, live.id, input.title, input.summary ?? null, body ? JSON.stringify(body) : null, input.priority,
          input.due_at ?? null, input.expires_at ?? null, JSON.stringify(input.actions), input.on_approve ? JSON.stringify(input.on_approve) : null, escalate, webLinks, integration ? input.kind : null],
      );
      const row = r.rows[0]!;
      await this.replaceLinks(tx, scope, row.id, input.links);
      const card = await this.toCard(tx, row, row.updated_at);
      return {
        result: { ok: true, card_id: row.id, version: row.version, created: false },
        changes: [{ verb: "inbox.card.deduped", ref: cardRef(row.id), after: { version: row.version, kept_human_edits: keepEdits } }],
        afterCommit: async () => this.emit(card),
      };
    }
    const suppressedBy = input.reopen ? null : await this.recentlyResolved(tx, scope.workspaceId, input);
    // A suppressed repeat is logged but changes no card, so nothing is announced.
    if (suppressedBy) {
      return {
        result: { ok: true, card_id: suppressedBy, version: 0, created: false, suppressed: true },
        changes: [{ verb: "inbox.card.suppressed", ref: cardRef(suppressedBy), after: { dedupe_key: input.dedupe_key } }],
      };
    }
    const id = newId("crd");
    const expires = input.expires_at ?? defaultExpiry(input.kind);
    const source = { recipe: input.recipe ?? null, actor: scope.actor, runtime_session_id: input.source_session_id ?? null };
    const r = await tx.query<CardRow>(
      `insert into cards(workspace_id,id,kind,state,dedupe_key,title,summary,body,priority,due_at,expires_at,source,on_approve,actions,created_by,web_links)
       values ($1,$2,$3,'open',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning *`,
      [scope.workspaceId, id, input.kind, input.dedupe_key, input.title, input.summary ?? null, input.body ? JSON.stringify(input.body) : null,
        input.priority, input.due_at ?? null, expires, JSON.stringify(source), input.on_approve ? JSON.stringify(input.on_approve) : null,
        JSON.stringify(input.actions), scope.actor, webLinks],
    );
    const row = r.rows[0]!;
    await this.replaceLinks(tx, scope, id, input.links);
    const card = await this.toCard(tx, row, row.updated_at);
    return {
      result: { ok: true, card_id: id, version: 1, created: true },
      changes: [{ verb: "inbox.card.publish", ref: cardRef(id), after: { kind: input.kind, dedupe_key: input.dedupe_key, recipe: input.recipe ?? null } }],
      afterCommit: async () => this.emit(card),
    };
  }

  // ------------------------------------------------------------------ update (agent, MCP: inbox_update)

  async update(tx: Tx, scope: WorkspaceScope, input: InboxUpdateInput): Promise<CardWrite<InboxUpdateResult>> {
    const row = input.card_id
      ? await this.lockById(tx, scope.workspaceId, input.card_id)
      : await this.selectLive(tx, scope.workspaceId, input.dedupe_key!, true);
    if (!row) throw new AppError("NOT_FOUND", "card not found");
    // The same check as publish, against the locked card's summary: an agent can't patch an invalid block in afterwards (Neon review, finding 4).
    if (input.patch?.body?.format === "openui") checkOpenUi(input.patch.body.content, input.patch.summary ?? row.summary, this.buttonOperations, this.operationEffect);
    if (input.expected_version && input.expected_version !== row.version) {
      throw new AppError("CONFLICT_STATE", "the card changed since you read it", { current_version: row.version });
    }
    let updated: CardRow;
    let change: OpChange;
    // Dayline runs and settles an integration card itself; an agent may not rewrite it or mark it done (ADR-063).
    if (row.on_approve?.integration && (input.patch || (row.state === "executing" && input.resolve))) {
      throw new AppError("CONFLICT_STATE", "Dayline runs this integration card itself; call integrations_propose again to change it");
    }
    if (row.state === "executing") {
      if (input.patch || input.resolve !== "done" || !input.result) {
        throw new AppError("CONFLICT_STATE", "an executing card only accepts resolve=done with a result (house rule 5)");
      }
      updated = (await tx.query<CardRow>(
        `update cards set state='resolved', resolution='approved', resolved_at=now(), execution_outcome='ok', version=version+1, updated_at=now()
         where workspace_id=$1 and id=$2 returning *`, [scope.workspaceId, row.id])).rows[0]!;
      change = { verb: "inbox.card.executed", ref: cardRef(row.id), after: { result: input.result } };
    } else if (row.state === "resolved" || row.state === "archived") {
      throw new AppError("CONFLICT_STATE", "the card is already resolved");
    } else {
      const p = input.patch ?? {};
      const resolution = input.resolve === "done" ? "done" : input.resolve === "dismissed" ? "dismissed" : null;
      updated = (await tx.query<CardRow>(
        `update cards set title=coalesce($3,title), summary=coalesce($4,summary), body=coalesce($5,body), priority=coalesce($6,priority),
           due_at = case when $7::boolean then $8::timestamptz else due_at end,
           expires_at = case when $9::boolean then $10::timestamptz else expires_at end,
           state = case when $11::card_resolution is not null then 'resolved'::card_state else state end,
           resolution = coalesce($11::card_resolution, resolution),
           resolved_at = case when $11::card_resolution is not null then now() else resolved_at end,
           snoozed_until = case when $11::card_resolution is not null then null else snoozed_until end,
           version=version+1, updated_at=now()
         where workspace_id=$1 and id=$2 returning *`,
        [scope.workspaceId, row.id, p.title ?? null, p.summary ?? null, p.body ? JSON.stringify(p.body) : null, p.priority ?? null,
          p.due_at !== undefined, p.due_at ?? null, p.expires_at !== undefined, p.expires_at ?? null, resolution])).rows[0]!;
      change = { verb: resolution ? `inbox.card.${resolution}` : "inbox.card.update", ref: cardRef(row.id), before: { version: row.version }, after: { version: updated.version, patch: p, result: input.result ?? null } };
    }
    const card = await this.toCard(tx, updated, change.verb === "inbox.card.update" ? updated.updated_at : undefined);
    return {
      result: { ok: true, card_id: updated.id, version: updated.version, state: updated.state },
      changes: [change],
      afterCommit: async () => this.emit(card),
    };
  }

  // ------------------------------------------------------------------ human actions (inbox_edit_draft, inbox_act)

  async editDraft(tx: Tx, scope: WorkspaceScope, input: InboxEditDraftInput): Promise<CardWrite<{ card: Card }>> {
    const row = await this.lockById(tx, scope.workspaceId, input.card_id);
    if (!row) throw new AppError("NOT_FOUND", "card not found");
    if (row.version !== input.expected_version) throw new AppError("CONFLICT_STATE", "the card changed; refresh before editing", { current_version: row.version });
    if (row.state !== "open" && row.state !== "snoozed") throw new AppError("CONFLICT_STATE", "only open or snoozed drafts can be edited");
    const editable = row.body?.editable;
    if (!editable) throw new AppError("VALIDATION", "this card has no editable fields");
    // A pick-one field takes only one of its own options (the approval payload is what the agent acts on).
    for (const f of editable.fields) {
      const v = input.fields[f.name];
      if (f.type === "choice" && v !== undefined && !f.options?.some((o) => o.value === v)) throw new AppError("VALIDATION", `${f.label}: pick one of the options`);
    }
    const before = editable.fields.map((f) => ({ name: f.name, value: f.value }));
    const nextFields = editable.fields.map((f) => (input.fields[f.name] !== undefined ? { ...f, value: input.fields[f.name]! } : f));
    const body = { ...row.body!, editable: { ...editable, fields: nextFields } };
    const updated = (await tx.query<CardRow>("update cards set body=$3, version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *", [scope.workspaceId, row.id, JSON.stringify(body)])).rows[0]!;
    const card = await this.toCard(tx, updated);
    return {
      result: { card },
      changes: [{ verb: "inbox.card.edit", ref: cardRef(row.id), before, after: nextFields.map((f) => ({ name: f.name, value: f.value })) }],
      afterCommit: async () => this.emit(card),
    };
  }

  /** The card's one state machine for a person's actions (spec §3, §6.2). */
  async act(tx: Tx, scope: WorkspaceScope, a: InboxActInput): Promise<CardWrite<{ card: Card }>> {
    const cardId = a.card_id;
    if (a.action === "approve" || a.action === "retry") {
      const linked = await tx.query(`select w.state,w.revision,c.watch_revision from cards c
        join watch_work p on p.workspace_id=c.workspace_id and p.id=c.watch_work_id
        join watches w on w.workspace_id=p.workspace_id and w.id=p.watch_id where c.workspace_id=$1 and c.id=$2 for update of w`,
        [scope.workspaceId, cardId]);
      const watch = linked.rows[0];
      if (watch && (watch.state !== "active" || watch.revision !== watch.watch_revision)) throw new AppError("CONFLICT_STATE", "The watch changed. Refresh this draft.");
    }
    const row = await this.lockById(tx, scope.workspaceId, cardId);
    if (!row) throw new AppError("NOT_FOUND", "card not found");
    if (row.version !== a.expected_version) throw new AppError("CONFLICT_STATE", "the card changed since you looked at it; refresh", { current_version: row.version });
    let sql: string; let params: unknown[] = [scope.workspaceId, cardId]; let dispatch = false;
    const isLiveOpen = row.state === "open";
    // An approved action that ended unconfirmed (unknown) or failed (error) may already have happened:
    // it goes through Retry, with the "I checked" confirmation, never through a fresh Approve (spec §6.2).
    const uncertain = row.execution_outcome === "unknown" || row.execution_outcome === "error";
    switch (a.action) {
      case "approve": {
        if (!isLiveOpen) throw new AppError("CONFLICT_STATE", "only open cards can be approved");
        if (uncertain && row.on_approve) throw new AppError("CONFLICT_STATE", "this action may already have run: check the external system, then Retry or Mark done");
        if (row.on_approve) {
          const sha = approvalSha(row);
          sql = `update cards set state='executing', execution_outcome='pending', approval_nonce=$3, payload_sha256=$4, approved_by=$5, approved_at=now(),
                   execution_started_at=null, execution_turn_ref=null, version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *`;
          params = [...params, randomBytes(16), sha, scope.actor];
          dispatch = true;
        } else {
          sql = `update cards set state='resolved', resolution='approved', resolved_at=now(), approved_by=$3, approved_at=now(), version=version+1, updated_at=now()
                 where workspace_id=$1 and id=$2 returning *`;
          params = [...params, scope.actor];
        }
        break;
      }
      case "deny":
        if (!isLiveOpen) throw new AppError("CONFLICT_STATE", "only open cards can be denied");
        sql = "update cards set state='resolved', resolution='denied', resolved_at=now(), version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *";
        break;
      case "snooze": {
        if (row.state !== "open" && row.state !== "snoozed") throw new AppError("CONFLICT_STATE", "only open cards can be snoozed");
        if (!a.until || Date.parse(a.until) <= Date.now()) throw new AppError("VALIDATION", "snooze needs a future `until`");
        sql = "update cards set state='snoozed', snoozed_until=$3, version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *";
        params = [...params, a.until];
        break;
      }
      case "dismiss":
      case "done": {
        if (row.state !== "open" && row.state !== "snoozed") throw new AppError("CONFLICT_STATE", "the card is not open");
        if (uncertain && a.action === "dismiss") throw new AppError("CONFLICT_STATE", "an unknown outcome must be checked: Retry or Mark done");
        const res = a.action === "done" ? "done" : "dismissed";
        sql = `update cards set state='resolved', resolution='${res}', dismiss_reason=$3, resolved_at=now(), snoozed_until=null, version=version+1, updated_at=now()
               where workspace_id=$1 and id=$2 returning *`;
        params = [...params, a.action === "dismiss" ? a.reason ?? null : null];
        break;
      }
      case "retry": {
        if (!(isLiveOpen && uncertain && row.on_approve)) throw new AppError("CONFLICT_STATE", "retry is only for an approved action whose outcome is unknown");
        if (!a.confirm_checked) throw new AppError("VALIDATION", "confirm that you checked the external system first (confirm_checked)");
        const sha = approvalSha(row);
        sql = `update cards set state='executing', execution_outcome='pending', approval_nonce=$3, payload_sha256=$4, approved_by=$5, approved_at=now(),
                 execution_started_at=null, execution_turn_ref=null, version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *`;
        params = [...params, randomBytes(16), sha, scope.actor];
        dispatch = true;
        break;
      }
      case "reopen": {
        if (row.state !== "resolved") throw new AppError("CONFLICT_STATE", "only resolved cards can be reopened");
        const clash = await this.selectLive(tx, scope.workspaceId, row.dedupe_key);
        if (clash) throw new AppError("CONFLICT_STATE", "another live card already uses this dedupe_key", { card_id: clash.id });
        sql = `update cards set state='open', resolution=null, resolved_at=null, dismiss_reason=null, execution_outcome=null, version=version+1, updated_at=now()
               where workspace_id=$1 and id=$2 returning *`;
        break;
      }
    }
    const updated = (await tx.query<CardRow>(sql, params)).rows[0]!;
    const card = await this.toCard(tx, updated);
    // Dismissing logs as `inbox.card.dismissed`, the same verb as an agent's resolve=dismissed.
    const changes: OpChange[] = [{ verb: `inbox.card.${a.action === "dismiss" ? "dismissed" : a.action}`, ref: cardRef(cardId), before: { state: row.state, version: row.version }, after: { state: updated.state, version: updated.version, reason: a.reason ?? null } }];
    // Track it (ADR-029): a commitment approved without an on_approve action becomes a task, in this transaction.
    if (a.action === "approve" && row.kind === "commitment" && !row.on_approve && this.tracker) changes.push(...(await this.tracker(tx, scope, card)));
    return {
      result: { card },
      changes,
      // After commit: the live update, then the approved action goes to the runtime once. A failed dispatch is
      // logged by the runner; the sweep retries unclaimed executions (spec §6.2).
      afterCommit: async () => { this.emit(card); if (dispatch) await this.dispatch(card); },
    };
  }

  // ------------------------------------------------------------------ reads

  async get(workspaceId: string, ref: { cardId?: string; dedupeKey?: string }): Promise<(Card & { approval?: { nonce: string; payload_sha256: string; approved_by: string | null } }) | null> {
    const r = ref.cardId
      ? await this.db.query<CardRow>("select * from cards where workspace_id=$1 and id=$2", [workspaceId, ref.cardId])
      : await this.db.query<CardRow>("select * from cards where workspace_id=$1 and dedupe_key=$2 order by created_at desc limit 1", [workspaceId, ref.dedupeKey]);
    const row = r.rows[0];
    if (!row) return null;
    const card = await this.toCard(this.db, row);
    if (row.state === "executing" && row.approval_nonce && row.payload_sha256) {
      return { ...card, approval: { nonce: row.approval_nonce.toString("hex"), payload_sha256: row.payload_sha256.toString("hex"), approved_by: row.approved_by } };
    }
    return card;
  }

  async list(
    workspaceId: string,
    q: { view?: "needs_me" | "ready" | "archive" | "all"; kinds?: string[]; limit?: number; since?: string; cursor?: string; states?: string[] },
  ): Promise<{ cards: Card[]; nextCursor: string | null }> {
    const view = q.view ?? "all";
    const archive = view === "archive";
    const where: string[] = ["workspace_id=$1"];
    const params: unknown[] = [workspaceId];
    if (view === "needs_me") where.push("state in ('open','executing') and kind in ('approval','draft','commitment','followup','alert')");
    if (view === "ready") where.push("state='open' and kind in ('briefing','report')");
    if (archive) where.push("state in ('resolved','archived')");
    if (view === "all" && !q.states?.length) where.push("state in ('open','snoozed','executing')");
    if (q.states?.length) { params.push(q.states); where.push(`state = any($${params.length}::card_state[])`); }
    if (q.kinds?.length) { params.push(q.kinds); where.push(`kind = any($${params.length}::card_kind[])`); }
    if (q.since) { params.push(q.since); where.push(`updated_at >= $${params.length}`); }
    if (q.cursor) {
      const cur = decodeCursor(q.cursor, archive);
      if (cur.mode === "archive") {
        if (cur.resolved_at === null) {
          params.push(cur.id);
          where.push(`(resolved_at is null and id > $${params.length})`);
        } else {
          params.push(cur.resolved_at, cur.id);
          const rP = params.length - 1;
          const idP = params.length;
          where.push(`(resolved_at is null or resolved_at < $${rP}::timestamptz or (resolved_at = $${rP}::timestamptz and id > $${idP}))`);
        }
      } else if (cur.due_at === null) {
        params.push(cur.priority, cur.updated_at, cur.id);
        const pP = params.length - 2;
        const uP = params.length - 1;
        const idP = params.length;
        where.push(`(priority > $${pP}::card_priority or (priority = $${pP}::card_priority and due_at is null and (updated_at < $${uP}::timestamptz or (updated_at = $${uP}::timestamptz and id > $${idP}))))`);
      } else {
        params.push(cur.priority, cur.due_at, cur.updated_at, cur.id);
        const pP = params.length - 3;
        const dP = params.length - 2;
        const uP = params.length - 1;
        const idP = params.length;
        where.push(`(priority > $${pP}::card_priority or (priority = $${pP}::card_priority and (due_at is null or due_at > $${dP}::timestamptz or (due_at = $${dP}::timestamptz and (updated_at < $${uP}::timestamptz or (updated_at = $${uP}::timestamptz and id > $${idP}))))))`);
      }
    }
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    params.push(limit + 1);
    const order = archive ? "resolved_at desc nulls last, id asc" : "priority asc, due_at asc nulls last, updated_at desc, id asc";
    const r = await this.db.query<ListedCardRow>(
      `select *,
         to_char(due_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as _due_at_raw,
         to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as _updated_at_raw,
         to_char(resolved_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as _resolved_at_raw
       from cards where ${where.join(" and ")} order by ${order} limit $${params.length}`,
      params,
    );
    const hasMore = r.rows.length > limit;
    const page = hasMore ? r.rows.slice(0, limit) : r.rows;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last
      ? encodeCursor(archive
        ? { mode: "archive", resolved_at: last._resolved_at_raw, id: last.id }
        : { mode: "live", priority: last.priority, due_at: last._due_at_raw, updated_at: last._updated_at_raw, id: last.id })
      : null;
    return { cards: await Promise.all(page.map((row) => this.toCard(this.db, row))), nextCursor };
  }

  // ------------------------------------------------------------------ sweep (spec §10)

  async sweep(): Promise<{ woken: number; expired: number; archived: number; unknown: number; purged: number }> {
    const changed: CardRow[] = [];
    const counts = await withTx(this.db, async (tx) => {
      const lock = await tx.query<{ ok: boolean }>("select pg_try_advisory_xact_lock(727002) as ok");
      if (!lock.rows[0]?.ok) return { woken: 0, expired: 0, archived: 0, unknown: 0, purged: 0 };
      const woken = await tx.query<CardRow>("update cards set state='open', snoozed_until=null, version=version+1, updated_at=now() where state='snoozed' and snoozed_until <= now() returning *");
      const expired = await tx.query<CardRow>("update cards set state='resolved', resolution='expired', resolved_at=now(), snoozed_until=null, version=version+1, updated_at=now() where state in ('open','snoozed') and expires_at <= now() and coalesce(execution_outcome::text,'') not in ('unknown','error') returning *");
      const archived = await tx.query<CardRow>("update cards set state='archived', version=version+1, updated_at=now() where state='resolved' and resolved_at <= now() - interval '7 days' returning *");
      const unknown = await tx.query<CardRow>(
        `update cards set state='open', execution_outcome='unknown', approval_nonce=null, payload_sha256=null, execution_started_at=null, execution_turn_ref=null, version=version+1, updated_at=now()
         where state='executing' and coalesce(execution_started_at, approved_at) <= now() - interval '10 minutes' returning *`);
      const purged = await tx.query("delete from idempotency_keys where expires_at <= now()");
      await tx.query("delete from oauth_states where expires_at <= now()");
      for (const r of [...woken.rows, ...expired.rows, ...archived.rows, ...unknown.rows]) {
        await recordAction(tx, { workspaceId: r.workspace_id, actor: "system", verb: "inbox.card.sweep", subject: cardRef(r.id), after: { state: r.state, resolution: r.resolution, outcome: r.execution_outcome } });
        changed.push(r);
      }
      return { woken: woken.rowCount ?? 0, expired: expired.rowCount ?? 0, archived: archived.rowCount ?? 0, unknown: unknown.rowCount ?? 0, purged: purged.rowCount ?? 0 };
    });
    for (const r of changed) this.emit(await this.toCard(this.db, r));
    return counts;
  }

  /** Approved proposals that were never claimed (no runtime at approve time, or a crash before the claim): the sweep dispatches them (spec §6.2). */
  async unclaimedExecuting(): Promise<Card[]> {
    const r = await this.db.query<CardRow>("select * from cards where state='executing' and execution_started_at is null and approved_at <= now() - interval '20 seconds' order by approved_at limit 20");
    return Promise.all(r.rows.map((row) => this.toCard(this.db, row)));
  }

  /** Atomic claim before send (spec §6.2). Returns the card only to the single caller that wins the claim. */
  async claimExecution(workspaceId: string, cardId: string): Promise<Card | null> {
    const r = await this.db.query<CardRow>(
      "update cards set execution_started_at=now() where workspace_id=$1 and id=$2 and state='executing' and execution_started_at is null returning *",
      [workspaceId, cardId]);
    return r.rows[0] ? this.toCard(this.db, r.rows[0]) : null;
  }

  async recordExecutionRef(workspaceId: string, cardId: string, turnRef: string | null) {
    await this.db.query("update cards set execution_turn_ref=$3 where workspace_id=$1 and id=$2 and state='executing'", [workspaceId, cardId, turnRef]);
  }

  /**
   * The runtime finished the turn that carried an approved proposal (spec §6.2 step 4). A receipt
   * (inbox_update resolve=done) arrives inside the turn, so a card still `executing` now ended without
   * one: `ok` → outcome unknown, `error` → outcome error. Either way the human checks, then Retry or Mark done.
   */
  async turnEnded(workspaceId: string, turnRef: string, status: "ok" | "error" | "interrupted" | "unknown") {
    const outcome = status === "error" ? "error" : "unknown";
    const changed = await withTx(this.db, async (tx) => {
      const r = await tx.query<CardRow>(
        `update cards set state='open', execution_outcome=$3, approval_nonce=null, payload_sha256=null, execution_started_at=null, execution_turn_ref=null, version=version+1, updated_at=now()
         where workspace_id=$1 and execution_turn_ref=$2 and state='executing' returning *`, [workspaceId, turnRef, outcome]);
      for (const row of r.rows) await recordAction(tx, { workspaceId, actor: "system", verb: "inbox.card.turn_ended", subject: cardRef(row.id), after: { state: row.state, outcome } });
      return r.rows;
    });
    for (const row of changed) this.emit(await this.toCard(this.db, row));
  }

  /**
   * Dayline ran an approved integration call itself (ADR-063). Success resolves the card with the result; a failure
   * reopens it with outcome `error`, so the person checks, then Retry or Mark done, as for a runtime turn.
   */
  async finishExecution(workspaceId: string, cardId: string, out: { ok: true; summary: string } | { ok: false; error: string }) {
    const row = await withTx(this.db, async (tx) => {
      const r = out.ok
        ? await tx.query<CardRow>(`update cards set state='resolved', resolution='approved', resolved_at=now(), execution_outcome='ok', version=version+1, updated_at=now()
            where workspace_id=$1 and id=$2 and state='executing' returning *`, [workspaceId, cardId])
        : await tx.query<CardRow>(`update cards set state='open', execution_outcome='error', approval_nonce=null, payload_sha256=null, execution_started_at=null, execution_turn_ref=null, version=version+1, updated_at=now()
            where workspace_id=$1 and id=$2 and state='executing' returning *`, [workspaceId, cardId]);
      const updated = r.rows[0];
      if (updated) await recordAction(tx, { workspaceId, actor: "system", verb: out.ok ? "inbox.card.executed" : "inbox.card.turn_ended", subject: cardRef(cardId),
        after: out.ok ? { result: { summary: out.summary } } : { state: updated.state, outcome: "error", error: out.error } });
      return updated ?? null;
    });
    if (row) this.emit(await this.toCard(this.db, row));
  }

  // ------------------------------------------------------------------ helpers

  private async selectLive(tx: Tx | Db, workspaceId: string, dedupeKey: string, lock = false): Promise<CardRow | null> {
    const r = await tx.query<CardRow>(
      `select * from cards where workspace_id=$1 and dedupe_key=$2 and state = any($3::card_state[]) ${lock ? "for update" : ""}`,
      [workspaceId, dedupeKey, LIVE as unknown as string[]]);
    return r.rows[0] ?? null;
  }

  private async lockById(tx: Tx, workspaceId: string, id: string): Promise<CardRow | null> {
    const r = await tx.query<CardRow>("select * from cards where workspace_id=$1 and id=$2 for update", [workspaceId, id]);
    return r.rows[0] ?? null;
  }

  private async humanEditedSinceLastPublish(tx: Tx, live: CardRow): Promise<boolean> {
    const r = await tx.query<{ verb: string }>(
      "select verb from actions where workspace_id=$1 and subject=$2 and verb in ('inbox.card.edit','inbox.card.publish','inbox.card.deduped') order by at desc limit 1",
      [live.workspace_id, cardRef(live.id)]);
    return r.rows[0]?.verb === "inbox.card.edit";
  }

  private async recentlyResolved(tx: Tx, workspaceId: string, input: InboxPublishInput): Promise<string | null> {
    const days = SUPPRESSION_DAYS[input.kind];
    if (!days) return null;
    // A task opened again after its result was put away gets a new result (ADR-060).
    const r = await tx.query<{ id: string }>(
      `select id from cards c where workspace_id=$1 and dedupe_key=$2 and state in ('resolved','archived')
         and resolved_at >= now() - ($3 || ' days')::interval
         and not ($4::text is not null and c.watch_work_id is not null and c.watch_work_id <> $4::text)
         and not (dedupe_key like 'task-done:%' and exists (select 1 from tasks t where t.workspace_id=c.workspace_id and t.id=substring(c.dedupe_key from 11)
               and (t.status='open' or t.completed_at > c.resolved_at)))
       order by resolved_at desc limit 1`,
      [workspaceId, input.dedupe_key, String(days), input.watch_work_id ?? null]);
    return r.rows[0]?.id ?? null;
  }

  /** The card's links to records, replaced on every publish like its web links (which are on the card row). */
  private async replaceLinks(tx: Tx, scope: WorkspaceScope, cardId: string, links: InboxPublishInput["links"]) {
    const from = cardRef(cardId);
    await tx.query("delete from entity_links where workspace_id=$1 and from_ref=$2", [scope.workspaceId, from]);
    for (const l of links) {
      if (!l.ref) continue;
      await tx.query(
        "insert into entity_links(workspace_id,from_ref,to_ref,kind,meta,created_by) values ($1,$2,$3,$4,$5,$6) on conflict do nothing",
        [scope.workspaceId, from, l.ref, l.kind, JSON.stringify({ title: l.title ?? null }), scope.actor]);
    }
  }

  /** `written`: the card's own time when its write's action row isn't logged yet (publish and patch log after the handler). */
  private async toCard(q: Tx | Db, r: CardRow, written?: string): Promise<Card> {
    const links = await q.query<{ to_ref: string; kind: string; meta: Record<string, unknown> | null }>(
      "select to_ref, kind, meta from entity_links where workspace_id=$1 and from_ref=$2 order by created_at", [r.workspace_id, cardRef(r.id)]);
    // When the agent last wrote a report or briefing, from the action log: updated_at also moves on snooze, wake and sweeps.
    let writtenAt: string | null = null;
    if (r.kind === "report" || r.kind === "briefing") {
      writtenAt = written ?? (await q.query<{ at: string | null }>(
        `select max(at) as at from actions where workspace_id=$1 and subject=$2
           and verb in ('inbox.card.publish','inbox.card.deduped','inbox.card.update')`, [r.workspace_id, cardRef(r.id)])).rows[0]?.at ?? r.created_at;
    }
    return {
      id: r.id, workspaceId: r.workspace_id, kind: r.kind, state: r.state, resolution: r.resolution, dismissReason: r.dismiss_reason,
      dedupeKey: r.dedupe_key, version: r.version, title: r.title, summary: r.summary, body: r.body, priority: r.priority,
      dueAt: r.due_at, expiresAt: r.expires_at, snoozedUntil: r.snoozed_until, resolvedAt: r.resolved_at, source: r.source,
      onApprove: r.on_approve, actions: r.actions, executionOutcome: r.execution_outcome, approvedAt: r.approved_at,
      links: [...r.web_links, ...links.rows.map((l) => ({ ref: l.to_ref, kind: l.kind, meta: l.meta }))],
      createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at, writtenAt,
    };
  }
}

function defaultExpiry(kind: InboxPublishInput["kind"]): string | null {
  const h = DEFAULT_EXPIRY_HOURS[kind];
  return h ? new Date(Date.now() + h * 3600_000).toISOString() : null;
}

interface ListedCardRow extends CardRow {
  _due_at_raw: string | null;
  _updated_at_raw: string;
  _resolved_at_raw: string | null;
}

const IsoTimestamp = z.string().datetime({ offset: true });
const LiveCursor = z.object({ mode: z.literal("live"), priority: CardPriority, due_at: IsoTimestamp.nullable(), updated_at: IsoTimestamp, id: z.string().min(1) });
const ArchiveCursor = z.object({ mode: z.literal("archive"), resolved_at: IsoTimestamp.nullable(), id: z.string().min(1) });
type InboxCursor = z.infer<typeof LiveCursor> | z.infer<typeof ArchiveCursor>;

function encodeCursor(c: InboxCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

function decodeCursor(raw: string, archive: boolean): InboxCursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    return archive ? ArchiveCursor.parse(parsed) : LiveCursor.parse(parsed);
  } catch {
    throw new AppError("VALIDATION", "invalid cursor");
  }
}
