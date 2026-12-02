import { newId } from "../../core/ids.js";
import { Temporal } from "temporal-polyfill";
import {
  CrmActivityDeleteInput,
  CrmAttentionInput,
  CrmCompanyCreateInput,
  CrmCompanyUpdateInput,
  CrmLogActivityInput,
  CrmMatchEmailsInput,
  CrmDealCreateInput,
  CrmDealUpdateInput,
  CrmDeleteInput,
  CrmListInput,
  CrmPersonCreateInput,
  CrmPersonUpdateInput,
  CrmPipelineInput,
  CrmRestoreInput,
  CrmTimelineInput,
  DEFAULT_CURRENCY,
  OPEN_DEAL_STAGES,
  STAGE_PROBABILITY,
  crmManifest,
  tasksManifest,
  type CalendarEvent,
  type Card,
  type CloseReason,
  type Company,
  type CrmActivity,
  type CrmAttentionRow,
  type ActivityKind,
  type CrmNextStep,
  type CrmPipelineClosingDeal,
  type CrmPipelineResult,
  type CrmPipelineStage,
  type CrmTimelineItem,
  type CrmTimelineVia,
  type Deal,
  type DealStage,
  type Engagement,
  type Money,
  type Note,
  type OpenDealStage,
  type Person,
  type Task,
} from "@dayline/contracts";
import type { Db, Tx } from "../../db/pool.js";
import { AppError } from "../../core/errors.js";
import { inTrash, liveRecord, sameVersion } from "../../core/records.js";
import { parseRef, type Links } from "../../core/links.js";
import { defineOp, moduleReadable, type OpChange, type OpScope, type ServerModule } from "../../core/operations.js";

const dedupeTags = (tags?: string[]) => (tags ? [...new Set(tags)] : []);
const isTerminalStage = (s: DealStage) => s === "won" || s === "lost";
const STAGE_LABELS: Record<DealStage, string> = {
  lead: "Lead",
  qualified: "Qualified",
  proposal: "Proposal",
  negotiation: "Negotiation",
  won: "Won",
  lost: "Lost",
};

function formatMoney(amount: string, currency: string): string {
  const [intPart = "0", decPart] = amount.split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const code = currency.trim();
  return decPart !== undefined ? `${grouped}.${decPart} ${code}` : `${grouped} ${code}`;
}

const toMoney = (currency: string, amount: string): Money => ({
  currency: currency.trim(),
  amount,
  amountValue: Number(amount),
});

const maxIso = (a: string, b?: string | null): string => (b && Date.parse(b) > Date.parse(a) ? b : a);

const escapeLike = (q: string) => `%${q.replace(/[%_\\]/g, "\\$&")}%`;

// ---- SQL row shapes

interface CompanyRow {
  id: string; name: string; domain: string | null; notes: string | null; tags: string[];
  version: number; created_by: string; created_at: string; updated_at: string; deleted_at: string | null;
}

interface PersonRow {
  id: string; name: string; email: string | null; phone: string | null; job_title: string | null;
  company_id: string | null; company_name: string | null; company_deleted: boolean;
  notes: string | null; tags: string[]; keep_in_touch_days: number | null;
  version: number; created_by: string; created_at: string; updated_at: string; deleted_at: string | null;
}

interface DealRow {
  id: string; title: string; stage: DealStage; amount: string | null; currency: string | null;
  expected_close: string | null; closed_at: string | null;
  company_id: string | null; company_name: string | null; company_deleted: boolean;
  person_id: string | null; person_name: string | null; person_deleted: boolean;
  notes: string | null; tags: string[]; close_reason: CloseReason | null; close_note: string | null; source: string | null;
  version: number; created_by: string; created_at: string; updated_at: string; deleted_at: string | null;
}

const COMPANY_COLS = "c.id, c.name, c.domain, c.notes, c.tags, c.version, c.created_by, c.created_at, c.updated_at, c.deleted_at";
const PERSON_COLS = `p.id, p.name, p.email, p.phone, p.job_title, p.company_id,
  c.name as company_name, coalesce(c.deleted_at is not null, false) as company_deleted,
  p.notes, p.tags, p.keep_in_touch_days, p.version, p.created_by, p.created_at, p.updated_at, p.deleted_at`;
const DEAL_COLS = `d.id, d.title, d.stage, d.amount, d.currency, d.expected_close::text as expected_close, d.closed_at,
  d.company_id, c.name as company_name, coalesce(c.deleted_at is not null, false) as company_deleted,
  d.person_id, p.name as person_name, coalesce(p.deleted_at is not null, false) as person_deleted,
  d.notes, d.tags, d.close_reason, d.close_note, d.source, d.version, d.created_by, d.created_at, d.updated_at, d.deleted_at`;

// ---- Set-based derived queries (Decision 8)

/**
 * A write's response is stored for idempotent replay and can be replayed later to another token of the same
 * actor, or after Tasks is turned off: it never carries next-step task data. Readers get it from crm_list,
 * crm_timeline or workspace_get_context, where the grants of the reader apply (Codex review, round 2, C1).
 */
const forWrite = <T extends { nextStep: unknown }>(r: T): T => ({ ...r, nextStep: null });
/** A replayed write's stored result without task data, including results cached before writes stopped carrying it. */
function replayWithoutNextStep(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  return Object.fromEntries(Object.entries(result as Record<string, unknown>).map(([k, v]) =>
    [k, v && typeof v === "object" && !Array.isArray(v) && "nextStep" in v ? { ...(v as object), nextStep: null } : v]));
}

async function fetchLastActivity(q: Db | Tx, ws: string, refs: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!refs.length) return map;
  const r = await q.query<{ target_ref: string; last_link_at: string }>(
    `select target_ref, max(created_at) as last_link_at
       from (
         select from_ref as target_ref, created_at from entity_links where workspace_id = $1 and from_ref = any($2::text[])
         union all
         select to_ref as target_ref, created_at from entity_links where workspace_id = $1 and to_ref = any($2::text[])
         union all
         select x.ref, a.occurred_at from crm_activities a
           cross join lateral (values ('crm:person:' || a.person_id), ('crm:company:' || a.company_id), ('crm:deal:' || a.deal_id)) as x(ref)
          where a.workspace_id = $1 and x.ref = any($2::text[])
       ) x
      group by target_ref`,
    [ws, refs],
  );
  for (const row of r.rows) map.set(row.target_ref, row.last_link_at);
  return map;
}

async function fetchNextSteps(q: Db | Tx, ws: string, refs: string[], tasksOn: boolean): Promise<Map<string, CrmNextStep>> {
  const map = new Map<string, CrmNextStep>();
  if (!tasksOn || !refs.length) return map;
  const r = await q.query<{ target_ref: string; id: string; title: string; due_at: string | null; due_all_day: boolean; version: number }>(
    `select distinct on (l.target_ref)
            l.target_ref, t.id, t.title, t.due_at, t.due_all_day, t.version
       from (
         select from_ref as target_ref, to_ref as task_ref from entity_links
          where workspace_id = $1 and from_ref = any($2::text[]) and to_ref like 'tasks:task:%'
         union all
         select to_ref as target_ref, from_ref as task_ref from entity_links
          where workspace_id = $1 and to_ref = any($2::text[]) and from_ref like 'tasks:task:%'
       ) l
       join tasks t
         on t.workspace_id = $1
        and t.id = substring(l.task_ref from 12)
        and t.status = 'open'
        and t.deleted_at is null
      order by l.target_ref, t.due_at asc nulls last, t.created_at asc, t.id asc`,
    [ws, refs],
  );
  for (const row of r.rows) {
    map.set(row.target_ref, { ref: `tasks:task:${row.id}`, title: row.title, dueAt: row.due_at, dueAllDay: row.due_all_day, version: row.version });
  }
  return map;
}

async function fetchCompanyDealStats(q: Db | Tx, ws: string, companyIds: string[]): Promise<Map<string, { openDeals: number; openValue: Money[] }>> {
  const map = new Map<string, { openDeals: number; openValue: Money[] }>();
  if (!companyIds.length) return map;
  const r = await q.query<{ company_id: string; open_deals: number; currency: string | null; total_amount: string | null }>(
    `select company_id, count(*)::int as open_deals, currency, sum(amount)::text as total_amount
       from crm_deals
      where workspace_id = $1
        and company_id = any($2::text[])
        and deleted_at is null
        and stage not in ('won', 'lost')
      group by company_id, currency
      order by company_id, currency asc nulls last`,
    [ws, companyIds],
  );
  for (const row of r.rows) {
    const entry = map.get(row.company_id) ?? { openDeals: 0, openValue: [] };
    entry.openDeals += row.open_deals;
    if (row.currency && row.total_amount !== null) entry.openValue.push(toMoney(row.currency, row.total_amount));
    map.set(row.company_id, entry);
  }
  return map;
}

// ---- Engagement (spec 2026-12-01 §3.1, K8): touches are logged activities, counted per 30-day window.

interface Touches { last: string | null; last30: number; prev30: number; last90: number }
const NO_TOUCH: Touches = { last: null, last30: 0, prev30: 0, last90: 0 };
const TOUCH_COUNTS = `max(a.occurred_at) as last,
  count(*) filter (where a.occurred_at >= now() - interval '30 days')::int as last30,
  count(*) filter (where a.occurred_at >= now() - interval '60 days' and a.occurred_at < now() - interval '30 days')::int as prev30,
  count(*) filter (where a.occurred_at >= now() - interval '90 days')::int as last90`;

/** Cooling: four or more touches in the 30 days before, at most half as many since. Active: a touch in 30 days. Quiet: one in 90. */
function engagementOf(t: Touches): Engagement {
  if (t.prev30 >= 4 && t.last30 * 2 <= t.prev30) return "cooling";
  if (t.last30 > 0) return "active";
  if (t.last90 > 0) return "quiet";
  return "none";
}

async function fetchPersonTouches(q: Db | Tx, ws: string, ids: string[]): Promise<Map<string, Touches>> {
  const map = new Map<string, Touches>();
  if (!ids.length) return map;
  const r = await q.query<Touches & { id: string }>(
    `select x.owner as id, ${TOUCH_COUNTS} from (
       select a.person_id as owner, a.id from crm_activities a where a.workspace_id=$1 and a.person_id = any($2::text[])
       union
       select d.person_id, a.id from crm_deals d join crm_activities a on a.workspace_id=d.workspace_id and a.deal_id=d.id
        where d.workspace_id=$1 and d.person_id = any($2::text[]) and d.deleted_at is null
     ) x join crm_activities a on a.workspace_id=$1 and a.id=x.id group by x.owner`, [ws, ids]);
  for (const row of r.rows) map.set(row.id, row);
  return map;
}

/** A company's touches: logged on it, with its people, or on its deals. */
async function fetchCompanyTouches(q: Db | Tx, ws: string, ids: string[]): Promise<Map<string, Touches>> {
  const map = new Map<string, Touches>();
  if (!ids.length) return map;
  const r = await q.query<Touches & { id: string }>(
    `select x.owner as id, ${TOUCH_COUNTS} from (
       select a.company_id as owner, a.id from crm_activities a where a.workspace_id=$1 and a.company_id = any($2::text[])
       union
       select p.company_id, a.id from crm_people p join crm_activities a on a.workspace_id=p.workspace_id and a.person_id=p.id
        where p.workspace_id=$1 and p.company_id = any($2::text[]) and p.deleted_at is null
       union
       select d.company_id, a.id from crm_deals d join crm_activities a on a.workspace_id=d.workspace_id and a.deal_id=d.id
        where d.workspace_id=$1 and d.company_id = any($2::text[]) and d.deleted_at is null
     ) x join crm_activities a on a.workspace_id=$1 and a.id=x.id group by x.owner`, [ws, ids]);
  for (const row of r.rows) map.set(row.id, row);
  return map;
}

const workspaceTz = async (q: Db | Tx, ws: string) => (await q.query<{ timezone: string }>("select timezone from workspaces where id=$1", [ws])).rows[0]?.timezone ?? "UTC";
const localDay = (iso: string, tz: string) => Temporal.Instant.from(new Date(iso).toISOString()).toZonedDateTimeISO(tz).toPlainDate();

/** Days since each deal entered its current stage, from its newest history row. */
async function fetchDaysInStage(q: Db | Tx, ws: string, ids: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!ids.length) return map;
  const r = await q.query<{ deal_id: string; days: number }>(
    `select distinct on (deal_id) deal_id, floor(extract(epoch from now() - changed_at) / 86400)::int as days
       from crm_deal_stage_history where workspace_id=$1 and deal_id = any($2::text[]) order by deal_id, changed_at desc`, [ws, ids]);
  for (const row of r.rows) map.set(row.deal_id, Math.max(0, row.days));
  return map;
}

/** Who sent each deal: the person or company it links to with kind referred_by (K11). */
async function fetchReferredBy(q: Db | Tx, ws: string, refs: string[]): Promise<Map<string, { ref: string; title: string }>> {
  const map = new Map<string, { ref: string; title: string }>();
  if (!refs.length) return map;
  const r = await q.query<{ from_ref: string; to_ref: string; title: string | null }>(
    `select l.from_ref, l.to_ref, coalesce(p.name, c.name) as title from entity_links l
       left join crm_people p on p.workspace_id = l.workspace_id and l.to_ref = 'crm:person:' || p.id and p.deleted_at is null
       left join crm_companies c on c.workspace_id = l.workspace_id and l.to_ref = 'crm:company:' || c.id and c.deleted_at is null
      where l.workspace_id = $1 and l.kind = 'referred_by' and l.from_ref = any($2::text[]) order by l.created_at desc`, [ws, refs]);
  for (const row of r.rows) if (row.title && !map.has(row.from_ref)) map.set(row.from_ref, { ref: row.to_ref, title: row.title });
  return map;
}

/** Stage changes are history rows (K2): days in stage, the stage average and the stale reading read them. */
async function recordStage(tx: Tx, ws: string, dealId: string, from: DealStage | null, to: DealStage, actor: string) {
  await tx.query("insert into crm_deal_stage_history(workspace_id,id,deal_id,from_stage,to_stage,changed_by) values ($1,$2,$3,$4,$5,$6)",
    [ws, newId("dsh"), dealId, from, to, actor]);
}

async function enrichCompanies(q: Db | Tx, ws: string, rows: CompanyRow[], tasksOn: boolean): Promise<Company[]> {
  if (!rows.length) return [];
  const refs = rows.map((r) => `crm:company:${r.id}`);
  const ids = rows.map((r) => r.id);
  const lastAct = await fetchLastActivity(q, ws, refs);
  const nextSteps = await fetchNextSteps(q, ws, refs, tasksOn);
  const stats = await fetchCompanyDealStats(q, ws, ids);
  const touches = await fetchCompanyTouches(q, ws, ids);
  // Derived, never typed (K14): a customer has won a deal, a prospect has an open one.
  const rel = new Map((await q.query<{ company_id: string; won: boolean; open: boolean }>(
    `select company_id, bool_or(stage = 'won') as won, bool_or(stage not in ('won','lost')) as open from crm_deals
      where workspace_id=$1 and company_id = any($2::text[]) and deleted_at is null group by company_id`, [ws, ids])).rows.map((x) => [x.company_id, x]));
  return rows.map((r) => {
    const ref = `crm:company:${r.id}`;
    const st = stats.get(r.id) ?? { openDeals: 0, openValue: [] };
    const t = touches.get(r.id) ?? NO_TOUCH;
    const d = rel.get(r.id);
    return {
      id: r.id, ref, name: r.name, domain: r.domain, notes: r.notes, tags: r.tags ?? [],
      version: r.version, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at, deletedAt: r.deleted_at,
      nextStep: nextSteps.get(ref) ?? null,
      lastActivityAt: maxIso(r.updated_at, lastAct.get(ref)),
      openDeals: st.openDeals,
      openValue: st.openValue,
      lastTouchAt: t.last ? new Date(t.last).toISOString() : null,
      engagement: engagementOf(t),
      relationship: d?.won ? "customer" : d?.open ? "prospect" : null,
    };
  });
}

async function enrichPeople(q: Db | Tx, ws: string, rows: PersonRow[], tasksOn: boolean): Promise<Person[]> {
  if (!rows.length) return [];
  const refs = rows.map((r) => `crm:person:${r.id}`);
  const lastAct = await fetchLastActivity(q, ws, refs);
  const nextSteps = await fetchNextSteps(q, ws, refs, tasksOn);
  const touches = await fetchPersonTouches(q, ws, rows.map((r) => r.id));
  const tz = rows.some((r) => r.keep_in_touch_days) ? await workspaceTz(q, ws) : "UTC";
  return rows.map((r) => {
    const ref = `crm:person:${r.id}`;
    const t = touches.get(r.id) ?? NO_TOUCH;
    // Keep in touch (K9): due the given number of days after the last touch, or after the person was added.
    const due = r.keep_in_touch_days ? localDay(t.last ?? r.created_at, tz).add({ days: r.keep_in_touch_days }).toString() : null;
    return {
      id: r.id, ref, name: r.name, email: r.email, phone: r.phone, jobTitle: r.job_title,
      companyId: r.company_id, companyName: r.company_name, companyDeleted: !!r.company_deleted,
      notes: r.notes, tags: r.tags ?? [],
      version: r.version, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at, deletedAt: r.deleted_at,
      nextStep: nextSteps.get(ref) ?? null,
      lastActivityAt: maxIso(r.updated_at, lastAct.get(ref)),
      keepInTouchDays: r.keep_in_touch_days,
      lastTouchAt: t.last ? new Date(t.last).toISOString() : null,
      touches90d: t.last90,
      engagement: engagementOf(t),
      keepInTouchDue: due,
    };
  });
}

async function enrichDeals(q: Db | Tx, ws: string, rows: DealRow[], tasksOn: boolean): Promise<Deal[]> {
  if (!rows.length) return [];
  const refs = rows.map((r) => `crm:deal:${r.id}`);
  const lastAct = await fetchLastActivity(q, ws, refs);
  const nextSteps = await fetchNextSteps(q, ws, refs, tasksOn);
  const days = await fetchDaysInStage(q, ws, rows.map((r) => r.id));
  const referred = await fetchReferredBy(q, ws, refs);
  return rows.map((r) => {
    const ref = `crm:deal:${r.id}`;
    const currency = r.currency ? r.currency.trim() : null;
    return {
      id: r.id, ref, title: r.title, stage: r.stage,
      amount: r.amount, amountValue: r.amount !== null ? Number(r.amount) : null, currency,
      expectedClose: r.expected_close, closedAt: r.closed_at,
      companyId: r.company_id, companyName: r.company_name, companyDeleted: !!r.company_deleted,
      personId: r.person_id, personName: r.person_name, personDeleted: !!r.person_deleted,
      notes: r.notes, tags: r.tags ?? [],
      version: r.version, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at, deletedAt: r.deleted_at,
      nextStep: nextSteps.get(ref) ?? null,
      lastActivityAt: maxIso(r.updated_at, lastAct.get(ref)),
      closeReason: r.close_reason, closeNote: r.close_note, source: r.source,
      daysInStage: days.get(r.id) ?? 0,
      referredBy: referred.get(ref) ?? null,
    };
  });
}

async function loadCompanyRow(q: Db | Tx, ws: string, id: string): Promise<CompanyRow | null> {
  return (await q.query<CompanyRow>(`select ${COMPANY_COLS} from crm_companies c where c.workspace_id=$1 and c.id=$2`, [ws, id])).rows[0] ?? null;
}
async function loadPersonRow(q: Db | Tx, ws: string, id: string): Promise<PersonRow | null> {
  return (await q.query<PersonRow>(
    `select ${PERSON_COLS} from crm_people p left join crm_companies c on c.workspace_id=p.workspace_id and c.id=p.company_id where p.workspace_id=$1 and p.id=$2`,
    [ws, id],
  )).rows[0] ?? null;
}
async function loadDealRow(q: Db | Tx, ws: string, id: string): Promise<DealRow | null> {
  return (await q.query<DealRow>(
    `select ${DEAL_COLS} from crm_deals d
       left join crm_companies c on c.workspace_id=d.workspace_id and c.id=d.company_id
       left join crm_people p on p.workspace_id=d.workspace_id and p.id=d.person_id
      where d.workspace_id=$1 and d.id=$2`,
    [ws, id],
  )).rows[0] ?? null;
}

// ---- Duplicate protection with savepoint (Decision 6)

async function findLivePersonByEmail(tx: Tx, ws: string, email: string, excludeId?: string): Promise<string | null> {
  const r = excludeId
    ? await tx.query<{ id: string }>("select id from crm_people where workspace_id=$1 and lower(email)=lower($2) and deleted_at is null and id<>$3 limit 1", [ws, email, excludeId])
    : await tx.query<{ id: string }>("select id from crm_people where workspace_id=$1 and lower(email)=lower($2) and deleted_at is null limit 1", [ws, email]);
  return r.rows[0] ? `crm:person:${r.rows[0].id}` : null;
}

async function findLiveCompanyByDomain(tx: Tx, ws: string, domain: string, excludeId?: string): Promise<string | null> {
  const r = excludeId
    ? await tx.query<{ id: string }>("select id from crm_companies where workspace_id=$1 and lower(domain)=lower($2) and deleted_at is null and id<>$3 limit 1", [ws, domain, excludeId])
    : await tx.query<{ id: string }>("select id from crm_companies where workspace_id=$1 and lower(domain)=lower($2) and deleted_at is null limit 1", [ws, domain]);
  return r.rows[0] ? `crm:company:${r.rows[0].id}` : null;
}

async function runWithUniqueGuard<T>(
  tx: Tx,
  constraint: "crm_people_email_unique" | "crm_companies_domain_unique",
  message: string,
  findExisting: () => Promise<string | null>,
  write: () => Promise<T>,
): Promise<T> {
  const existing = await findExisting();
  if (existing) throw new AppError("CONFLICT_STATE", message, { existing_ref: existing });
  await tx.query("savepoint crm_unique");
  try {
    const out = await write();
    await tx.query("release savepoint crm_unique");
    return out;
  } catch (e) {
    const pgErr = e as { code?: string; constraint?: string };
    if (pgErr.code === "23505" && pgErr.constraint === constraint) {
      await tx.query("rollback to savepoint crm_unique");
      await tx.query("release savepoint crm_unique");
      const winner = await findExisting();
      throw new AppError("CONFLICT_STATE", message, winner ? { existing_ref: winner } : undefined);
    }
    throw e;
  }
}

// ---- Company by name or id (Decision 7)

async function resolveCompanyInput(
  tx: Tx,
  scope: OpScope,
  companyId: string | null | undefined,
  companyName: string | undefined,
  currentCompanyId: string | null = null,
): Promise<{ companyId: string | null; createdChange: OpChange | null }> {
  if (companyName !== undefined) {
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${scope.workspaceId}|crm-company|${companyName.toLowerCase()}`]);
    const matches = (await tx.query<{ id: string; name: string; domain: string | null }>(
      "select id, name, domain from crm_companies where workspace_id=$1 and lower(name)=lower($2) and deleted_at is null order by created_at asc, id asc",
      [scope.workspaceId, companyName],
    )).rows;
    if (matches.length === 0) {
      const id = newId("cmp");
      const r = await tx.query<{ id: string; name: string }>(
        "insert into crm_companies(workspace_id,id,name,created_by) values ($1,$2,$3,$4) returning id, name",
        [scope.workspaceId, id, companyName, scope.actor],
      );
      const c = r.rows[0]!;
      return { companyId: c.id, createdChange: { verb: "crm.company.created", ref: `crm:company:${c.id}`, title: c.name } };
    }
    if (matches.length === 1) return { companyId: matches[0]!.id, createdChange: null };
    throw new AppError("CONFLICT_STATE", `multiple companies are named "${companyName}"; pass company_id`, {
      candidates: matches.map((m) => ({ ref: `crm:company:${m.id}`, id: m.id, name: m.name, domain: m.domain })),
    });
  }
  if (companyId === undefined) return { companyId: currentCompanyId, createdChange: null };
  if (companyId === null) return { companyId: null, createdChange: null };
  if (companyId !== currentCompanyId) {
    const found = (await tx.query<{ id: string }>(
      "select id from crm_companies where workspace_id=$1 and id=$2 and deleted_at is null for share",
      [scope.workspaceId, companyId],
    )).rows[0];
    if (!found) throw new AppError("NOT_FOUND", "company not found");
  }
  return { companyId, createdChange: null };
}

async function resolvePersonInput(
  tx: Tx,
  workspaceId: string,
  personId: string | null | undefined,
  currentPersonId: string | null = null,
): Promise<string | null> {
  if (personId === undefined) return currentPersonId;
  if (personId === null) return null;
  if (personId !== currentPersonId) {
    const found = (await tx.query<{ id: string }>(
      "select id from crm_people where workspace_id=$1 and id=$2 and deleted_at is null for share",
      [workspaceId, personId],
    )).rows[0];
    if (!found) throw new AppError("NOT_FOUND", "person not found");
  }
  return personId;
}

// ---- Module definition

const CRM_GUIDE = [
  "CRM holds three record types: crm:company (an organisation), crm:person (a contact, optionally linked to a company via company_id or company_name), and crm:deal (an opportunity with fixed stages: lead, qualified, proposal, negotiation, won, lost).",
  "Create a person or company only when the user names one or a card's source clearly is one.",
  "On CONFLICT_STATE, reuse details.existing_ref (duplicate email or domain) or pick from details.candidates (multiple companies share that name) and pass company_id.",
  "A follow-up is a task: call tasks_create linked to the CRM record with kind \"about\". A conversation that already happened is an activity: after a call, a meeting or an email exchange with a known person, call crm_log_activity once with a one or two sentence summary, using idempotency_key \"<kind>:<source id>:<person id>\" so the same meeting is never logged twice.",
  "When you close a deal and know why, set close_reason; when you do not know, leave it and let the weekly review ask.",
  "crm_attention lists everything in the CRM that needs a look; read it instead of scanning lists.",
  "A person's engagement (active, cooling, quiet) comes from logged activities; never guess it.",
  "Weighted pipeline value uses fixed stage odds (lead 10%, qualified 35%, proposal 70%, negotiation 85%); say \"weighted\" whenever you quote it.",
  "To record who sent a deal, link the deal to that person or company with workspace_link kind \"referred_by\"; put where it came from in source.",
  "Before acting on any CRM change in workspace_changes, resolve its record with workspace_get_context(ref) and skip it if it is in trash or gone.",
  "For each person-authored crm.deal.stage_changed in workspace_changes: read the deal; if it is open, read its crm_timeline. Build the marker \"crm-next-step:<deal id>:<seq>\" from the change row itself (its ref, seq and title). When no linked task on the timeline has externalRef equal to that marker and the deal has no nextStep, create one follow-up task linked to the deal (kind \"about\") with external_ref and idempotency_key equal to that marker, and a title built only from the change row (never naming the stage). When a linked task has that marker and inbox_get(dedupe_key: marker) finds no card, publish one Inbox card with dedupe_key equal to that marker linked to the deal and task.",
  "For a person-authored crm.person.created in workspace_changes: resolve the person; if live, call workspace_search by their name or email, link the person to any matching notes or cards with workspace_link, and do nothing else.",
  "A deal's amount is in USD unless the person names another currency.",
  "Outward actions (sending emails or messages) always stay proposal cards with on_approve.",
  "Weekly review: once per ISO week, read crm_attention; if it returns anything, publish one report card with dedupe_key \"crm-review:<year>-w<two-digit week>\" (for example crm-review:2026-w49, crm-review:2027-w03), format openui: a StatStrip led by the open value with the weighted value beside it (both from crm_pipeline's openTotals and weightedTotals), then the rows under three headings, Deals, Close the loop and People, each row a RecordLink to its record with its reason. In a week with nothing to act on, publish nothing.",
  "Close reason: for a deal in crm_attention's closedNoReason whose reason you cannot tell from its timeline, publish one followup card titled \"Why did <deal title> close?\" with dedupe_key \"crm-close-reason:<deal id>\" and one choice field of at most five reasons: for a lost deal the four likeliest of price, timing, competitor, no_budget, no_decision and not_a_fit, plus other; for a won one fit, value, relationship, referral and other. On approve, set close_reason with crm_deal_update.",
  "Keep in touch: for a person in crm_attention's keepInTouchDue, publish one draft card with a short note to them, dedupe_key \"crm-keep-in-touch:<person id>:<yyyy-mm>\". Sending stays an approval.",
  "New contact: after a meeting with people outside the workspace, call crm_match_emails with its attendees; when any have no person in the CRM, publish one approval card for the meeting naming them all (\"Add Dana Reyes at Acme?\", or \"Add 2 people from the Acme kickoff?\"), with the company each domain matched, and dedupe_key \"crm-new-contact:<the event's id after its last colon, lowercased>\". On approve, crm_person_create for each, linked to the meeting.",
  "Start the project: when the person moves a deal to won and Projects is on, publish one approval card titled \"Start a project for <deal title>?\" with dedupe_key \"crm-won-project:<deal id>\" and a choice field: copy the plan from the most similar finished project (name it), or start empty. On approve, projects_create linked to the deal (links) with client_ref its company and copy_from when chosen, then create the tasks it returns with their idempotency keys.",
].join(" ");

export function crmModule(db: Db, links: Links): ServerModule {
  const addLinks = async (tx: Tx, scope: OpScope, fromRef: string, list?: { ref: string; kind?: string }[]): Promise<OpChange[]> => {
    const changes: OpChange[] = [];
    for (const l of list ?? []) {
      if (await links.add(tx, scope.workspaceId, fromRef, l.ref, l.kind ?? "related", scope.actor, scope.principal)) {
        changes.push({ verb: "link.created", ref: fromRef, after: { to: l.ref, kind: l.kind ?? "related" } });
      }
    }
    return changes;
  };

  /** Weighted value and days per stage, win rate and reasons over a period (K4, K5); stage totals filled in place. */
  async function pipelineDepth(ws: string, stages: CrmPipelineStage[], periodDays: number) {
    const avg = new Map((await db.query<{ stage: OpenDealStage; days: number }>(
      `select d.stage, floor(avg(floor(extract(epoch from now() - h.changed_at) / 86400)))::int as days from crm_deals d
         join lateral (select changed_at from crm_deal_stage_history h where h.workspace_id = d.workspace_id and h.deal_id = d.id order by changed_at desc limit 1) h on true
        where d.workspace_id = $1 and d.deleted_at is null and d.stage in ('lead','qualified','proposal','negotiation') group by d.stage`, [ws])).rows.map((r) => [r.stage, r.days]));
    const weightedCents = new Map<string, number>();
    for (const st of stages) {
      st.weighted = st.totals.map((t) => {
        const cents = Math.round((Math.round(t.amountValue * 100) * Math.round(STAGE_PROBABILITY[st.stage] * 100)) / 100); // whole cents and whole percents, rounded once
        weightedCents.set(t.currency, (weightedCents.get(t.currency) ?? 0) + cents);
        return toMoney(t.currency, (cents / 100).toFixed(2));
      });
      st.avgDays = st.count ? avg.get(st.stage) ?? 0 : null;
    }
    const closed = (await db.query<{ stage: "won" | "lost"; reason: CloseReason | null; n: number }>(
      `select stage, close_reason as reason, count(*)::int as n from crm_deals
        where workspace_id = $1 and deleted_at is null and stage in ('won','lost') and closed_at >= now() - make_interval(days => $2)
        group by stage, close_reason`, [ws, periodDays])).rows;
    const won = closed.filter((r) => r.stage === "won").reduce((n, r) => n + r.n, 0);
    const lost = closed.filter((r) => r.stage === "lost").reduce((n, r) => n + r.n, 0);
    const reasons = (s: "won" | "lost") => closed.filter((r) => r.stage === s && r.reason).map((r) => ({ reason: r.reason!, count: r.n })).sort((a, b) => b.count - a.count);
    return {
      weightedTotals: [...weightedCents.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([c, cents]) => toMoney(c, (cents / 100).toFixed(2))),
      winRate: { won, lost, rate: won + lost ? won / (won + lost) : null, percent: won + lost ? Math.round((won * 100) / (won + lost)) : null },
      reasons: { won: reasons("won"), lost: reasons("lost") },
      periodDays,
    };
  }

  return {
    manifest: crmManifest,
    // Swept in this order, deals before the people and companies they name, in one transaction.
    trash: [{ type: "crm:deal", table: "crm_deals" }, { type: "crm:person", table: "crm_people" }, { type: "crm:company", table: "crm_companies" }],
    replay: replayWithoutNextStep,
    guide: CRM_GUIDE,
    operations: [
      defineOp({
        name: "crm_company_create", module: "crm", effect: "write", actors: ["human", "agent"], input: CrmCompanyCreateInput,
        tool: { description: "Create a CRM company (name, optional domain, notes, tags, links). Duplicate live domains return CONFLICT_STATE with existing_ref." },
        handler: async ({ tx, scope }, input) => {
          const id = newId("cmp");
          const domain = input.domain ?? null;
          const insert = async () => {
            await tx.query(
              "insert into crm_companies(workspace_id,id,name,domain,notes,tags,created_by) values ($1,$2,$3,$4,$5,$6,$7)",
              [scope.workspaceId, id, input.name, domain, input.notes ?? null, dedupeTags(input.tags), scope.actor],
            );
          };
          if (domain !== null) {
            await runWithUniqueGuard(
              tx,
              "crm_companies_domain_unique",
              "a company with this domain already exists",
              () => findLiveCompanyByDomain(tx, scope.workspaceId, domain),
              insert,
            );
          } else {
            await insert();
          }
          const ref = `crm:company:${id}`;
          const linkChanges = await addLinks(tx, scope, ref, input.links);
          const tasksOn = await moduleReadable(tx, scope.workspaceId, tasksManifest, scope.principal);
          const row = (await loadCompanyRow(tx, scope.workspaceId, id))!;
          const [company] = await enrichCompanies(tx, scope.workspaceId, [row], tasksOn);
          return {
            result: { company: forWrite(company!) },
            changes: [{ verb: "crm.company.created", ref, title: company!.name }, ...linkChanges],
          };
        },
      }),
      defineOp({
        name: "crm_company_update", module: "crm", effect: "write", actors: ["human", "agent"], input: CrmCompanyUpdateInput,
        tool: { description: "Update a CRM company's name, domain, notes or tags. Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<CompanyRow>(
            `select ${COMPANY_COLS} from crm_companies c where c.workspace_id=$1 and c.id=$2 for update`,
            [scope.workspaceId, input.company_id],
          )).rows[0];
          liveRecord(cur, "company");
          sameVersion(cur, input.expected_version, "company");
          const nextName = input.name ?? cur.name;
          const nextDomain = input.domain === undefined ? cur.domain : input.domain;
          const nextNotes = input.notes === undefined ? cur.notes : input.notes;
          const nextTags = input.tags === undefined ? cur.tags : dedupeTags(input.tags);
          const update = async () => {
            await tx.query(
              "update crm_companies set name=$3, domain=$4, notes=$5, tags=$6, version=version+1, updated_at=now() where workspace_id=$1 and id=$2",
              [scope.workspaceId, cur.id, nextName, nextDomain, nextNotes, nextTags],
            );
          };
          if (nextDomain !== null) {
            await runWithUniqueGuard(
              tx,
              "crm_companies_domain_unique",
              "a company with this domain already exists",
              () => findLiveCompanyByDomain(tx, scope.workspaceId, nextDomain, cur.id),
              update,
            );
          } else {
            await update();
          }
          const tasksOn = await moduleReadable(tx, scope.workspaceId, tasksManifest, scope.principal);
          const row = (await loadCompanyRow(tx, scope.workspaceId, cur.id))!;
          const [company] = await enrichCompanies(tx, scope.workspaceId, [row], tasksOn);
          return {
            result: { company: forWrite(company!) },
            changes: [{ verb: "crm.company.updated", ref: company!.ref, title: company!.name, before: { version: cur.version }, after: { title: company!.name, version: company!.version } }],
          };
        },
      }),
      defineOp({
        name: "crm_person_create", module: "crm", effect: "write", actors: ["human", "agent"], input: CrmPersonCreateInput,
        tool: { description: "Create a CRM person (name, optional email, phone, job_title, company_id or company_name, notes, tags, links). Duplicate live emails return CONFLICT_STATE with existing_ref." },
        handler: async ({ tx, scope }, input) => {
          const { companyId, createdChange } = await resolveCompanyInput(tx, scope, input.company_id, input.company_name, null);
          const id = newId("per");
          const email = input.email ?? null;
          const insert = async () => {
            await tx.query(
              "insert into crm_people(workspace_id,id,name,email,phone,job_title,company_id,notes,tags,created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
              [scope.workspaceId, id, input.name, email, input.phone ?? null, input.job_title ?? null, companyId, input.notes ?? null, dedupeTags(input.tags), scope.actor],
            );
          };
          if (email !== null) {
            await runWithUniqueGuard(
              tx,
              "crm_people_email_unique",
              "a person with this email already exists",
              () => findLivePersonByEmail(tx, scope.workspaceId, email),
              insert,
            );
          } else {
            await insert();
          }
          const ref = `crm:person:${id}`;
          const linkChanges = await addLinks(tx, scope, ref, input.links);
          const tasksOn = await moduleReadable(tx, scope.workspaceId, tasksManifest, scope.principal);
          const row = (await loadPersonRow(tx, scope.workspaceId, id))!;
          const [person] = await enrichPeople(tx, scope.workspaceId, [row], tasksOn);
          const changes: OpChange[] = [];
          if (createdChange) changes.push(createdChange);
          changes.push({ verb: "crm.person.created", ref, title: person!.name });
          changes.push(...linkChanges);
          return { result: { person: forWrite(person!) }, changes };
        },
      }),
      defineOp({
        name: "crm_person_update", module: "crm", effect: "write", actors: ["human", "agent"], input: CrmPersonUpdateInput,
        tool: { description: "Update a CRM person's fields or company (by company_id or company_name), or keep_in_touch_days (7 to 365; null turns it off). Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<{
            id: string; name: string; email: string | null; phone: string | null; job_title: string | null;
            company_id: string | null; notes: string | null; tags: string[]; keep_in_touch_days: number | null; version: number; deleted_at: string | null;
          }>("select id, name, email, phone, job_title, company_id, notes, tags, keep_in_touch_days, version, deleted_at from crm_people where workspace_id=$1 and id=$2 for update", [scope.workspaceId, input.person_id])).rows[0];
          liveRecord(cur, "person");
          sameVersion(cur, input.expected_version, "person");
          const { companyId, createdChange } = await resolveCompanyInput(tx, scope, input.company_id, input.company_name, cur.company_id);
          const nextName = input.name ?? cur.name;
          const nextEmail = input.email === undefined ? cur.email : input.email;
          const nextPhone = input.phone === undefined ? cur.phone : input.phone;
          const nextJobTitle = input.job_title === undefined ? cur.job_title : input.job_title;
          const nextNotes = input.notes === undefined ? cur.notes : input.notes;
          const nextTags = input.tags === undefined ? cur.tags : dedupeTags(input.tags);
          const update = async () => {
            await tx.query(
              "update crm_people set name=$3, email=$4, phone=$5, job_title=$6, company_id=$7, notes=$8, tags=$9, keep_in_touch_days=$10, version=version+1, updated_at=now() where workspace_id=$1 and id=$2",
              [scope.workspaceId, cur.id, nextName, nextEmail, nextPhone, nextJobTitle, companyId, nextNotes, nextTags,
                input.keep_in_touch_days === undefined ? cur.keep_in_touch_days : input.keep_in_touch_days],
            );
          };
          if (nextEmail !== null) {
            await runWithUniqueGuard(
              tx,
              "crm_people_email_unique",
              "a person with this email already exists",
              () => findLivePersonByEmail(tx, scope.workspaceId, nextEmail, cur.id),
              update,
            );
          } else {
            await update();
          }
          const tasksOn = await moduleReadable(tx, scope.workspaceId, tasksManifest, scope.principal);
          const row = (await loadPersonRow(tx, scope.workspaceId, cur.id))!;
          const [person] = await enrichPeople(tx, scope.workspaceId, [row], tasksOn);
          const changes: OpChange[] = [];
          if (createdChange) changes.push(createdChange);
          changes.push({ verb: "crm.person.updated", ref: person!.ref, title: person!.name, before: { version: cur.version }, after: { title: person!.name, version: person!.version } });
          return { result: { person: forWrite(person!) }, changes };
        },
      }),
      defineOp({
        name: "crm_deal_create", module: "crm", effect: "write", actors: ["human", "agent"], input: CrmDealCreateInput,
        tool: { description: "Create a CRM deal (title, stage, optional amount & 3-letter currency (USD when left out), expected_close YYYY-MM-DD, company_id or company_name, person_id, source, notes, tags, links; close_reason and close_note when created won or lost)." },
        handler: async ({ tx, scope }, input) => {
          const { companyId, createdChange } = await resolveCompanyInput(tx, scope, input.company_id, input.company_name, null);
          const personId = await resolvePersonInput(tx, scope.workspaceId, input.person_id, null);
          const id = newId("del");
          const stage = input.stage;
          await tx.query(
            `insert into crm_deals(workspace_id,id,title,stage,amount,currency,expected_close,closed_at,company_id,person_id,notes,tags,created_by,close_reason,close_note,source)
             values ($1,$2,$3,$4,$5,$6,$7::date, case when $8::boolean then now() else null end, $9,$10,$11,$12,$13,$14,$15,$16)`,
            [
              scope.workspaceId, id, input.title, stage, input.amount ?? null, input.amount != null ? (input.currency ?? DEFAULT_CURRENCY) : null,
              input.expected_close ?? null, isTerminalStage(stage), companyId, personId,
              input.notes ?? null, dedupeTags(input.tags), scope.actor,
              // A reason belongs to a closed deal only.
              isTerminalStage(stage) ? input.close_reason ?? null : null, isTerminalStage(stage) ? input.close_note ?? null : null, input.source ?? null,
            ],
          );
          await recordStage(tx, scope.workspaceId, id, null, stage, scope.actor);
          const ref = `crm:deal:${id}`;
          const linkChanges = await addLinks(tx, scope, ref, input.links);
          const tasksOn = await moduleReadable(tx, scope.workspaceId, tasksManifest, scope.principal);
          const row = (await loadDealRow(tx, scope.workspaceId, id))!;
          const [deal] = await enrichDeals(tx, scope.workspaceId, [row], tasksOn);
          const changes: OpChange[] = [];
          if (createdChange) changes.push(createdChange);
          changes.push({ verb: "crm.deal.created", ref, title: deal!.title });
          changes.push(...linkChanges);
          return { result: { deal: forWrite(deal!) }, changes };
        },
      }),
      defineOp({
        name: "crm_deal_update", module: "crm", effect: "write", actors: ["human", "agent"], input: CrmDealUpdateInput,
        tool: { description: "Update a CRM deal (title, stage, amount & currency, expected_close, company_id/company_name, person_id, source, notes, tags, and on a won or lost deal close_reason and close_note). Reopening a closed deal clears its reason. Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<{
            id: string; title: string; stage: DealStage; amount: string | null; currency: string | null;
            expected_close: string | null; closed_at: string | null; company_id: string | null; person_id: string | null;
            notes: string | null; tags: string[]; close_reason: CloseReason | null; close_note: string | null; source: string | null; version: number; deleted_at: string | null;
          }>(
            "select id, title, stage, amount, currency, expected_close::text as expected_close, closed_at, company_id, person_id, notes, tags, close_reason, close_note, source, version, deleted_at from crm_deals where workspace_id=$1 and id=$2 for update",
            [scope.workspaceId, input.deal_id],
          )).rows[0];
          liveRecord(cur, "deal");
          sameVersion(cur, input.expected_version, "deal");
          const nextAmount = input.amount === undefined ? cur.amount : input.amount;
          // An amount added without a currency is in USD (founder, 2026-11-30), as on create.
          const keptCurrency = input.currency === undefined ? (cur.currency ? cur.currency.trim() : null) : input.currency;
          const nextCurrency = nextAmount !== null && keptCurrency === null && input.currency === undefined ? DEFAULT_CURRENCY : keptCurrency;
          if ((nextAmount === null) !== (nextCurrency === null)) {
            throw new AppError("VALIDATION", "amount and currency must both be set or both be null");
          }
          const { companyId, createdChange } = await resolveCompanyInput(tx, scope, input.company_id, input.company_name, cur.company_id);
          const personId = await resolvePersonInput(tx, scope.workspaceId, input.person_id, cur.person_id);
          const nextTitle = input.title ?? cur.title;
          const nextStage = input.stage ?? cur.stage;
          const nextExpectedClose = input.expected_close === undefined ? cur.expected_close : input.expected_close;
          const nextNotes = input.notes === undefined ? cur.notes : input.notes;
          const nextTags = input.tags === undefined ? cur.tags : dedupeTags(input.tags);
          // A reason belongs to how the deal closed: a new close starts without the old one, and reopening clears it (K1).
          const closed = isTerminalStage(nextStage);
          const sameClose = nextStage === cur.stage;
          const nextReason = !closed ? null : input.close_reason !== undefined ? input.close_reason : sameClose ? cur.close_reason : null;
          const nextNote = !closed ? null : input.close_note !== undefined ? input.close_note : sameClose ? cur.close_note : null;
          const nextSource = input.source === undefined ? cur.source : input.source;
          // Undo of a move (the reverse of the newest history row, by this actor, within 10 minutes): that row is taken
          // back, so days in stage keep counting, and a re-closed deal gets the closed_at it had (Fable review, 3 and 5).
          const newest = nextStage === cur.stage ? undefined : (await tx.query<{ id: string; from_stage: DealStage | null; to_stage: DealStage; changed_by: string; recent: boolean }>(
            "select id, from_stage, to_stage, changed_by, changed_at > now() - interval '10 minutes' as recent from crm_deal_stage_history where workspace_id=$1 and deal_id=$2 order by changed_at desc limit 1",
            [scope.workspaceId, cur.id])).rows[0];
          const undo = !!newest && newest.recent && newest.changed_by === scope.actor && newest.from_stage === nextStage && newest.to_stage === cur.stage;
          let closedAt: string | null = null;
          if (undo) {
            await tx.query("delete from crm_deal_stage_history where workspace_id=$1 and id=$2", [scope.workspaceId, newest!.id]);
            if (isTerminalStage(nextStage)) closedAt = (await tx.query<{ changed_at: string }>(
              "select changed_at from crm_deal_stage_history where workspace_id=$1 and deal_id=$2 order by changed_at desc limit 1", [scope.workspaceId, cur.id])).rows[0]?.changed_at ?? null;
          }
          await tx.query(
            `update crm_deals
                set title=$3, stage=$4, amount=$5, currency=$6, expected_close=$7::date, close_reason=$12, close_note=$13, source=$14,
                    closed_at = case
                      when $4 in ('won', 'lost') and stage <> $4 then coalesce($15::timestamptz, now())
                      when $4 not in ('won', 'lost') then null
                      else closed_at
                    end,
                    company_id=$8, person_id=$9, notes=$10, tags=$11, version=version+1, updated_at=now()
              where workspace_id=$1 and id=$2`,
            [scope.workspaceId, cur.id, nextTitle, nextStage, nextAmount, nextCurrency, nextExpectedClose, companyId, personId, nextNotes, nextTags, nextReason, nextNote, nextSource, closedAt],
          );
          if (nextStage !== cur.stage && !undo) await recordStage(tx, scope.workspaceId, cur.id, cur.stage, nextStage, scope.actor);
          const tasksOn = await moduleReadable(tx, scope.workspaceId, tasksManifest, scope.principal);
          const row = (await loadDealRow(tx, scope.workspaceId, cur.id))!;
          const [deal] = await enrichDeals(tx, scope.workspaceId, [row], tasksOn);
          const changes: OpChange[] = [];
          if (createdChange) changes.push(createdChange);
          changes.push({
            verb: "crm.deal.updated", ref: deal!.ref, title: deal!.title,
            before: { stage: cur.stage, version: cur.version },
            after: { title: deal!.title, stage: deal!.stage, version: deal!.version },
          });
          if (deal!.stage !== cur.stage) {
            changes.push({
              verb: "crm.deal.stage_changed", ref: deal!.ref, title: deal!.title,
              before: { stage: cur.stage, version: cur.version },
              after: { title: deal!.title, stage: deal!.stage, version: deal!.version },
            });
          }
          return { result: { deal: forWrite(deal!) }, changes };
        },
      }),
      defineOp({
        name: "crm_delete", module: "crm", effect: "write", actors: ["human", "agent"], input: CrmDeleteInput,
        tool: { description: "Move a CRM person, company or deal (by ref) to trash for 30 days. Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const p = parseRef(input.ref);
          if (p.module !== "crm" || (p.type !== "person" && p.type !== "company" && p.type !== "deal")) {
            throw new AppError("VALIDATION", "ref must be a crm:person, crm:company, or crm:deal");
          }
          const table = p.type === "person" ? "crm_people" : p.type === "company" ? "crm_companies" : "crm_deals";
          const titleCol = p.type === "deal" ? "title" : "name";
          const cur = (await tx.query<{ id: string; title: string; version: number; deleted_at: string | null }>(
            `select id, ${titleCol} as title, version, deleted_at from ${table} where workspace_id=$1 and id=$2 for update`,
            [scope.workspaceId, p.id],
          )).rows[0];
          liveRecord(cur, p.type);
          sameVersion(cur, input.expected_version, p.type);
          const updated = (await tx.query<{ version: number; deleted_at: string }>(
            `update ${table} set deleted_at=now(), version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning version, deleted_at`,
            [scope.workspaceId, cur.id],
          )).rows[0]!;
          const tasksOn = await moduleReadable(tx, scope.workspaceId, tasksManifest, scope.principal);
          let record: Person | Company | Deal;
          if (p.type === "company") record = (await enrichCompanies(tx, scope.workspaceId, [(await loadCompanyRow(tx, scope.workspaceId, cur.id))!], tasksOn))[0]!;
          else if (p.type === "person") record = (await enrichPeople(tx, scope.workspaceId, [(await loadPersonRow(tx, scope.workspaceId, cur.id))!], tasksOn))[0]!;
          else record = (await enrichDeals(tx, scope.workspaceId, [(await loadDealRow(tx, scope.workspaceId, cur.id))!], tasksOn))[0]!;
          return {
            result: { ref: record.ref, kind: p.type, record: forWrite(record) },
            changes: [{
              verb: `crm.${p.type}.deleted`, ref: record.ref, title: cur.title,
              before: { version: cur.version },
              after: { title: cur.title, version: updated.version, deletedAt: updated.deleted_at },
            }],
          };
        },
      }),
      defineOp({
        name: "crm_restore", module: "crm", effect: "write", actors: ["human", "agent"], input: CrmRestoreInput,
        tool: { description: "Restore a trashed CRM person, company or deal (by ref). Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const p = parseRef(input.ref);
          if (p.module !== "crm" || (p.type !== "person" && p.type !== "company" && p.type !== "deal")) {
            throw new AppError("VALIDATION", "ref must be a crm:person, crm:company, or crm:deal");
          }
          const table = p.type === "person" ? "crm_people" : p.type === "company" ? "crm_companies" : "crm_deals";
          const titleCol = p.type === "deal" ? "title" : "name";
          const extraCol = p.type === "person" ? ", email as unique_val" : p.type === "company" ? ", domain as unique_val" : ", null::text as unique_val";
          const cur = (await tx.query<{ id: string; title: string; version: number; deleted_at: string | null; unique_val: string | null }>(
            `select id, ${titleCol} as title, version, deleted_at${extraCol} from ${table} where workspace_id=$1 and id=$2 for update`,
            [scope.workspaceId, p.id],
          )).rows[0];
          if (!cur) throw new AppError("NOT_FOUND", `${p.type} not found`);
          inTrash(cur, p.type);
          sameVersion(cur, input.expected_version, p.type);
          const restore = async () => {
            await tx.query(
              `update ${table} set deleted_at=null, version=version+1, updated_at=now() where workspace_id=$1 and id=$2`,
              [scope.workspaceId, cur.id],
            );
          };
          if (p.type === "person" && cur.unique_val !== null) {
            await runWithUniqueGuard(
              tx,
              "crm_people_email_unique",
              "a live person with this email already exists",
              () => findLivePersonByEmail(tx, scope.workspaceId, cur.unique_val!, cur.id),
              restore,
            );
          } else if (p.type === "company" && cur.unique_val !== null) {
            await runWithUniqueGuard(
              tx,
              "crm_companies_domain_unique",
              "a live company with this domain already exists",
              () => findLiveCompanyByDomain(tx, scope.workspaceId, cur.unique_val!, cur.id),
              restore,
            );
          } else {
            await restore();
          }
          const tasksOn = await moduleReadable(tx, scope.workspaceId, tasksManifest, scope.principal);
          let record: Person | Company | Deal;
          if (p.type === "company") record = (await enrichCompanies(tx, scope.workspaceId, [(await loadCompanyRow(tx, scope.workspaceId, cur.id))!], tasksOn))[0]!;
          else if (p.type === "person") record = (await enrichPeople(tx, scope.workspaceId, [(await loadPersonRow(tx, scope.workspaceId, cur.id))!], tasksOn))[0]!;
          else record = (await enrichDeals(tx, scope.workspaceId, [(await loadDealRow(tx, scope.workspaceId, cur.id))!], tasksOn))[0]!;
          return {
            result: { ref: record.ref, kind: p.type, record: forWrite(record) },
            changes: [{
              verb: `crm.${p.type}.restored`, ref: record.ref, title: cur.title,
              before: { version: cur.version },
              after: { title: cur.title, version: record.version },
            }],
          };
        },
      }),
      defineOp({
        name: "crm_list", module: "crm", effect: "read", actors: ["human", "agent"], input: CrmListInput,
        tool: { description: "List CRM people, companies or deals with nextStep, lastActivityAt and (people, companies) engagement. Filter by query, company_id, stage, stale_days, engagement, keep_in_touch_due (people), close_reason, source (deals), or in_trash." },
        direct: async (scope, input) => {
          const ws = scope.workspaceId;
          // Engagement and keep-in-touch are read from activities after the rows are found: read wider, then filter.
          const derived = !!input.engagement || !!input.keep_in_touch_due;
          const sqlLimit = derived ? 500 : input.limit;
          const todayIso = derived ? Temporal.Now.plainDateISO(await workspaceTz(db, ws)).toString() : "";
          const keep = <T extends { engagement: Engagement; keepInTouchDue?: string | null }>(items: T[]) => items
            .filter((x) => (!input.engagement || x.engagement === input.engagement) && (!input.keep_in_touch_due || (!!x.keepInTouchDue && x.keepInTouchDue <= todayIso)))
            .slice(0, input.limit);
          const inTrash = !!input.in_trash;
          const q = input.query?.trim() || null;
          const like = q ? escapeLike(q) : null;
          const staleDays = input.stale_days ?? null;
          const tasksOn = await moduleReadable(db, ws, tasksManifest, scope.principal);

          if (input.kind === "company") {
            const r = await db.query<CompanyRow>(
              `select ${COMPANY_COLS}
                 from crm_companies c
                where c.workspace_id = $1
                  and (${inTrash ? "c.deleted_at is not null" : "c.deleted_at is null"})
                  and ($2::text is null or c.search @@ websearch_to_tsquery('simple', $2) or c.name ilike $3 or c.domain ilike $3)
                  and ($4::text is null or c.id = $4)
                  and (
                    $5::int is null
                    or greatest(
                      c.updated_at,
                      coalesce((
                        select max(l.created_at) from entity_links l
                         where l.workspace_id = c.workspace_id
                           and (l.from_ref = 'crm:company:' || c.id or l.to_ref = 'crm:company:' || c.id)
                      ), '-infinity'::timestamptz), coalesce((select max(a.occurred_at) from crm_activities a where a.workspace_id = c.workspace_id and a.company_id = c.id), '-infinity'::timestamptz)
                    ) < now() - make_interval(days => $5)
                  )
                order by ${inTrash ? "c.deleted_at desc, c.updated_at desc" : "c.updated_at desc, c.id desc"}
                limit $6`,
              [ws, q, like, input.company_id ?? null, staleDays, sqlLimit],
            );
            return { kind: "company" as const, items: keep(await enrichCompanies(db, ws, r.rows, tasksOn)) };
          }

          if (input.kind === "person") {
            const r = await db.query<PersonRow>(
              `select ${PERSON_COLS}
                 from crm_people p
                 left join crm_companies c on c.workspace_id = p.workspace_id and c.id = p.company_id
                where p.workspace_id = $1
                  and (${inTrash ? "p.deleted_at is not null" : "p.deleted_at is null"})
                  and ($2::text is null or p.search @@ websearch_to_tsquery('simple', $2) or p.name ilike $3 or p.email ilike $3 or p.job_title ilike $3)
                  and ($4::text is null or p.company_id = $4)
                  and (
                    $5::int is null
                    or greatest(
                      p.updated_at,
                      coalesce((
                        select max(l.created_at) from entity_links l
                         where l.workspace_id = p.workspace_id
                           and (l.from_ref = 'crm:person:' || p.id or l.to_ref = 'crm:person:' || p.id)
                      ), '-infinity'::timestamptz), coalesce((select max(a.occurred_at) from crm_activities a where a.workspace_id = p.workspace_id and a.person_id = p.id), '-infinity'::timestamptz)
                    ) < now() - make_interval(days => $5)
                  )
                order by ${inTrash ? "p.deleted_at desc, p.updated_at desc" : "p.updated_at desc, p.id desc"}
                limit $6`,
              [ws, q, like, input.company_id ?? null, staleDays, sqlLimit],
            );
            return { kind: "person" as const, items: keep(await enrichPeople(db, ws, r.rows, tasksOn)) };
          }

          const r = await db.query<DealRow>(
            `select ${DEAL_COLS}
               from crm_deals d
               left join crm_companies c on c.workspace_id = d.workspace_id and c.id = d.company_id
               left join crm_people p on p.workspace_id = d.workspace_id and p.id = d.person_id
              where d.workspace_id = $1
                and (${inTrash ? "d.deleted_at is not null" : "d.deleted_at is null"})
                and ($2::text is null or d.search @@ websearch_to_tsquery('simple', $2) or d.title ilike $3)
                and ($4::text is null or d.company_id = $4)
                and ($5::text is null or d.stage = $5)
                and (
                  $6::int is null
                  or greatest(
                    d.updated_at,
                    coalesce((
                      select max(l.created_at) from entity_links l
                       where l.workspace_id = d.workspace_id
                         and (l.from_ref = 'crm:deal:' || d.id or l.to_ref = 'crm:deal:' || d.id)
                    ), '-infinity'::timestamptz), coalesce((select max(a.occurred_at) from crm_activities a where a.workspace_id = d.workspace_id and a.deal_id = d.id), '-infinity'::timestamptz)
                  ) < now() - make_interval(days => $6)
                )
                and ($8::text is null or d.close_reason = $8)
                and ($9::text is null or lower(d.source) = lower($9))
              order by ${inTrash ? "d.deleted_at desc, d.updated_at desc" : "case when d.stage in ('won', 'lost') then 1 else 0 end, d.updated_at desc, d.id desc"}
              limit $7`,
            [ws, q, like, input.company_id ?? null, input.stage ?? null, staleDays, input.limit, input.close_reason ?? null, input.source ?? null],
          );
          return { kind: "deal" as const, items: await enrichDeals(db, ws, r.rows, tasksOn) };
        },
      }),
      defineOp({
        name: "crm_timeline", module: "crm", effect: "read", actors: ["human", "agent"], input: CrmTimelineInput,
        tool: { description: "Read records linked to a CRM person, company (including its live people and deals) or deal, and its logged activities, newest first, with via." },
        direct: async (scope, input) => {
          const ws = scope.workspaceId;
          const p = parseRef(input.ref);
          if (p.module !== "crm" || (p.type !== "person" && p.type !== "company" && p.type !== "deal")) {
            throw new AppError("VALIDATION", "ref must be a crm:person, crm:company, or crm:deal");
          }
          const table = p.type === "person" ? "crm_people" : p.type === "company" ? "crm_companies" : "crm_deals";
          const titleCol = p.type === "deal" ? "title" : "name";
          const root = (await db.query<{ id: string; title: string }>(
            `select id, ${titleCol} as title from ${table} where workspace_id=$1 and id=$2 and deleted_at is null`,
            [ws, p.id],
          )).rows[0];
          if (!root) throw new AppError("NOT_FOUND", `${p.type} not found`);

          const sourceMap = new Map<string, string>([[input.ref, root.title]]);
          if (p.type === "company") {
            const members = await db.query<{ ref: string; title: string }>(
              `select 'crm:person:' || id as ref, name as title from crm_people where workspace_id=$1 and company_id=$2 and deleted_at is null
               union all
               select 'crm:deal:' || id as ref, title from crm_deals where workspace_id=$1 and company_id=$2 and deleted_at is null`,
              [ws, p.id],
            );
            for (const m of members.rows) sourceMap.set(m.ref, m.title);
          }

          const sourceRefs = [...sourceMap.keys()];
          const linkRows = (await db.query<{ from_ref: string; to_ref: string; kind: string; created_at: string }>(
            `select from_ref, to_ref, kind, created_at
               from entity_links
              where workspace_id = $1
                and (from_ref = any($2::text[]) or to_ref = any($2::text[]))
              order by created_at desc`,
            [ws, sourceRefs],
          )).rows;

          const byTarget = new Map<string, { via: CrmTimelineVia[]; seenVia: Set<string>; linkCreatedAt: string }>();
          for (const row of linkRows) {
            const fromIn = sourceMap.has(row.from_ref);
            const toIn = sourceMap.has(row.to_ref);
            if (fromIn === toIn) continue; // skip self or internal links between the company's own records
            const target = fromIn ? row.to_ref : row.from_ref;
            const viaRef = fromIn ? row.from_ref : row.to_ref;
            const entry = byTarget.get(target) ?? { via: [], seenVia: new Set<string>(), linkCreatedAt: row.created_at };
            const viaKey = `${viaRef}|${row.kind}`;
            if (!entry.seenVia.has(viaKey)) {
              entry.seenVia.add(viaKey);
              entry.via.push({ ref: viaRef, title: sourceMap.get(viaRef)!, kind: row.kind });
            }
            if (Date.parse(row.created_at) > Date.parse(entry.linkCreatedAt)) entry.linkCreatedAt = row.created_at;
            byTarget.set(target, entry);
          }

          // The link query has finished and released its pool client; now resolve each distinct target once.
          const resolved: { item: CrmTimelineItem; linkCreatedAt: string }[] = [];
          for (const [target, entry] of byTarget) {
            let info;
            try { info = await links.resolve(db, ws, target, scope.principal); } catch { info = null; }
            if (!info) continue;
            const tp = parseRef(target);
            const type = `${tp.module}:${tp.type}`;
            if (type === "tasks:task") {
              const t = info.record as Task;
              resolved.push({
                linkCreatedAt: entry.linkCreatedAt,
                item: {
                  ref: target, type, title: info.title, summary: info.summary ?? null,
                  at: t.updatedAt, via: entry.via,
                  status: t.status, dueAt: t.dueAt, completedAt: t.completedAt,
                  externalRef: t.externalRef, updatedAt: t.updatedAt, version: t.version,
                },
              });
            } else if (type === "notes:note") {
              const n = info.record as Note;
              resolved.push({
                linkCreatedAt: entry.linkCreatedAt,
                item: {
                  ref: target, type, title: info.title, summary: info.summary ?? null,
                  at: n.updatedAt, via: entry.via,
                  updatedAt: n.updatedAt, version: n.version,
                },
              });
            } else if (type === "inbox:card") {
              const c = info.record as Card;
              resolved.push({
                linkCreatedAt: entry.linkCreatedAt,
                item: {
                  ref: target, type, title: info.title, summary: info.summary ?? null,
                  at: c.updatedAt, via: entry.via,
                  state: c.state, updatedAt: c.updatedAt, version: c.version,
                },
              });
            } else if (type === "calendar:event") {
              const ev = info.record as CalendarEvent;
              resolved.push({
                linkCreatedAt: entry.linkCreatedAt,
                item: {
                  ref: target, type, title: info.title, summary: info.summary ?? null,
                  at: ev.start, via: entry.via,
                  start: ev.start,
                  ...(ev.url ? { url: ev.url } : {}),
                },
              });
            } else {
              const rec = info.record as { updatedAt?: string; createdAt?: string } | null;
              const at = rec?.updatedAt ?? rec?.createdAt ?? entry.linkCreatedAt;
              resolved.push({
                linkCreatedAt: entry.linkCreatedAt,
                item: {
                  ref: target, type, title: info.title, summary: info.summary ?? null,
                  at, via: entry.via,
                  ...(rec?.updatedAt ? { updatedAt: rec.updatedAt } : {}),
                },
              });
            }
          }

          // Logged activities (K7): on this record, and for a company also with its people and on its deals.
          const acts = await db.query<{ id: string; kind: CrmActivity["kind"]; direction: "in" | "out" | null; occurred_at: string; summary: string; created_at: string }>(
            p.type === "company"
              ? `select a.id, a.kind, a.direction, a.occurred_at, a.summary, a.created_at from crm_activities a where a.workspace_id=$1 and (a.company_id=$2
                   or a.person_id in (select id from crm_people where workspace_id=$1 and company_id=$2)
                   or a.deal_id in (select id from crm_deals where workspace_id=$1 and company_id=$2)) order by a.occurred_at desc limit 200`
              : p.type === "person"
                ? `select a.id, a.kind, a.direction, a.occurred_at, a.summary, a.created_at from crm_activities a where a.workspace_id=$1 and (a.person_id=$2
                     or a.deal_id in (select id from crm_deals where workspace_id=$1 and person_id=$2 and deleted_at is null)) order by a.occurred_at desc limit 200`
                : `select a.id, a.kind, a.direction, a.occurred_at, a.summary, a.created_at from crm_activities a where a.workspace_id=$1 and a.deal_id=$2 order by a.occurred_at desc limit 200`,
            [ws, p.id]);
          for (const a of acts.rows) {
            const at = new Date(a.occurred_at).toISOString();
            resolved.push({ linkCreatedAt: new Date(a.created_at).toISOString(), item: { ref: `crm:activity:${a.id}`, type: "crm:activity", title: a.summary, summary: null, at, via: [], activityKind: a.kind, direction: a.direction } });
          }
          resolved.sort((a, b) =>
            (Date.parse(b.item.at) - Date.parse(a.item.at))
            || (Date.parse(b.linkCreatedAt) - Date.parse(a.linkCreatedAt))
            || a.item.ref.localeCompare(b.item.ref),
          );
          return { ref: input.ref, items: resolved.map((x) => x.item) };
        },
      }),
      defineOp({
        name: "crm_pipeline", module: "crm", effect: "read", actors: ["human", "agent"], input: CrmPipelineInput,
        tool: { description: "Complete workspace pipeline summary: open deal counts, currency totals, weighted totals (fixed stage odds) and average days per stage, won this month (workspace timezone), win rate and close reasons over period_days (default 90), deals without a next step, and deals closing in the next 30 days." },
        direct: async (scope, input): Promise<CrmPipelineResult> => {
          const ws = scope.workspaceId;
          const timezone = (await db.query<{ timezone: string }>("select timezone from workspaces where id=$1", [ws])).rows[0]?.timezone ?? "UTC";
          const tasksOn = await moduleReadable(db, ws, tasksManifest, scope.principal);

          const today = Temporal.Now.plainDateISO(timezone);
          const monthStart = today.with({ day: 1 }).toZonedDateTime({ timeZone: timezone }).toInstant().toString();
          const nextMonthStart = today.with({ day: 1 }).add({ months: 1 }).toZonedDateTime({ timeZone: timezone }).toInstant().toString();
          const month = `${today.year}-${String(today.month).padStart(2, "0")}`;
          const todayStr = today.toString();
          const in30Str = today.add({ days: 30 }).toString();

          const stageRows = (await db.query<{ stage: OpenDealStage; n: number; currency: string | null; total_amount: string | null }>(
            `select stage, count(*)::int as n, currency, sum(amount)::text as total_amount
               from crm_deals
              where workspace_id = $1
                and deleted_at is null
                and stage in ('lead', 'qualified', 'proposal', 'negotiation')
              group by stage, currency
              order by stage, currency asc nulls last`,
            [ws],
          )).rows;

          const stageMap = new Map<OpenDealStage, CrmPipelineStage>(
            OPEN_DEAL_STAGES.map((stage) => [stage, { stage, count: 0, totals: [], weighted: [], avgDays: null }]),
          );
          for (const r of stageRows) {
            const st = stageMap.get(r.stage)!;
            st.count += r.n;
            if (r.currency && r.total_amount !== null) st.totals.push(toMoney(r.currency, r.total_amount));
          }
          const stages = OPEN_DEAL_STAGES.map((s) => stageMap.get(s)!);

          const wonRows = (await db.query<{ n: number; currency: string | null; total_amount: string | null }>(
            `select count(*)::int as n, currency, sum(amount)::text as total_amount
               from crm_deals
              where workspace_id = $1
                and deleted_at is null
                and stage = 'won'
                and closed_at >= $2::timestamptz
                and closed_at < $3::timestamptz
              group by currency
              order by currency asc nulls last`,
            [ws, monthStart, nextMonthStart],
          )).rows;
          let wonCount = 0;
          const wonTotals: Money[] = [];
          for (const r of wonRows) {
            wonCount += r.n;
            if (r.currency && r.total_amount !== null) wonTotals.push(toMoney(r.currency, r.total_amount));
          }

          let noNextStepCount: number | undefined;
          if (tasksOn) {
            noNextStepCount = (await db.query<{ n: number }>(
              `select count(*)::int as n
                 from crm_deals d
                where d.workspace_id = $1
                  and d.deleted_at is null
                  and d.stage in ('lead', 'qualified', 'proposal', 'negotiation')
                  and not exists (
                    select 1
                      from entity_links l
                      join tasks t
                        on t.workspace_id = d.workspace_id
                       and t.status = 'open'
                       and t.deleted_at is null
                       and (
                         (l.from_ref = 'crm:deal:' || d.id and l.to_ref = 'tasks:task:' || t.id)
                         or (l.to_ref = 'crm:deal:' || d.id and l.from_ref = 'tasks:task:' || t.id)
                       )
                     where l.workspace_id = d.workspace_id
                       and (l.from_ref = 'crm:deal:' || d.id or l.to_ref = 'crm:deal:' || d.id)
                  )`,
              [ws],
            )).rows[0]?.n ?? 0;
          }

          const closingRows = (await db.query<{
            id: string; title: string; stage: OpenDealStage; amount: string | null; currency: string | null;
            expected_close: string; company_id: string | null; company_name: string | null; company_deleted: boolean;
          }>(
            `select d.id, d.title, d.stage, d.amount, d.currency, d.expected_close::text as expected_close,
                    d.company_id, c.name as company_name, coalesce(c.deleted_at is not null, false) as company_deleted
               from crm_deals d
               left join crm_companies c on c.workspace_id = d.workspace_id and c.id = d.company_id
              where d.workspace_id = $1
                and d.deleted_at is null
                and d.stage in ('lead', 'qualified', 'proposal', 'negotiation')
                and d.expected_close is not null
                and d.expected_close >= $2::date
                and d.expected_close <= $3::date
              order by d.expected_close asc, d.updated_at desc, d.id desc`,
            [ws, todayStr, in30Str],
          )).rows;

          const closingRefs = closingRows.map((r) => `crm:deal:${r.id}`);
          const nextSteps = await fetchNextSteps(db, ws, closingRefs, tasksOn);
          const closingSoon: CrmPipelineClosingDeal[] = closingRows.map((r) => {
            const ref = `crm:deal:${r.id}`;
            return {
              id: r.id, ref, title: r.title, stage: r.stage,
              amount: r.amount, amountValue: r.amount !== null ? Number(r.amount) : null,
              currency: r.currency ? r.currency.trim() : null,
              expectedClose: r.expected_close,
              companyId: r.company_id, companyName: r.company_name, companyDeleted: !!r.company_deleted,
              nextStep: nextSteps.get(ref) ?? null,
            };
          });

          // Per currency, never summed across currencies: the open total, and one value per open stage
          // (in stage order) so a chart can draw one series per currency with @Each.
          const currencies = [...new Set(stages.flatMap((st) => st.totals.map((t) => t.currency)))].sort();
          const series = currencies.map((c) => ({ currency: c, values: stages.map((st) => st.totals.find((t) => t.currency === c)?.amountValue ?? 0) }));
          // From the same read as the stage totals, added as exact cents, so the chart and the totals always agree
          // and the string stays exact (Codex review C5, rounds 1 and 2).
          const cents = new Map<string, bigint>();
          for (const r of stageRows) {
            if (!r.currency || r.total_amount === null) continue;
            const [whole, frac = ""] = r.total_amount.split(".");
            const c = BigInt(whole!) * 100n + BigInt((frac + "00").slice(0, 2));
            const cur = r.currency.trim();
            cents.set(cur, (cents.get(cur) ?? 0n) + c);
          }
          const openTotals: Money[] = [...cents.entries()].sort(([a], [b]) => a.localeCompare(b))
            .map(([cur, c]) => toMoney(cur, `${c / 100n}.${String(c % 100n).padStart(2, "0")}`));

          return {
            timezone,
            stages,
            series,
            openTotals,
            wonThisMonth: { month, count: wonCount, totals: wonTotals },
            ...(tasksOn ? { noNextStepCount } : {}),
            closingSoon,
            ...(await pipelineDepth(ws, stages, input.period_days)),
          };
        },
      }),
      defineOp({
        name: "crm_log_activity", module: "crm", effect: "write", actors: ["human", "agent"], input: CrmLogActivityInput,
        tool: { description: "Log a conversation that already happened (call, meeting, email or note) on a CRM person, company or deal (about: its ref), with a one or two sentence summary. One on a deal counts for the deal's person and company too. Use idempotency_key \"<kind>:<source id>:<person id>\" so the same meeting is logged once." },
        handler: async ({ tx, scope }, input) => {
          const p = parseRef(input.about);
          if (p.module !== "crm" || (p.type !== "person" && p.type !== "company" && p.type !== "deal")) throw new AppError("VALIDATION", "about must be a crm:person, crm:company, or crm:deal");
          const table = p.type === "person" ? "crm_people" : p.type === "company" ? "crm_companies" : "crm_deals";
          const rec = (await tx.query<{ id: string; title: string; deleted_at: string | null; person_id: string | null; company_id: string | null }>(
            p.type === "deal" ? "select id, title, deleted_at, person_id, company_id from crm_deals where workspace_id=$1 and id=$2 for share"
              : `select id, name as title, deleted_at, null::text as person_id, null::text as company_id from ${table} where workspace_id=$1 and id=$2 for share`,
            [scope.workspaceId, p.id])).rows[0];
          liveRecord(rec, p.type);
          // A deal's activity is on the deal alone: its person and company read it through the deal, so purging one of
          // them from trash never takes a live deal's calls with it (Fable review, finding 6).
          const ids = { person: p.type === "person" ? rec.id : null, company: p.type === "company" ? rec.id : null, deal: p.type === "deal" ? rec.id : null };
          const id = newId("cac");
          const row = (await tx.query<{ id: string; kind: CrmActivity["kind"]; direction: "in" | "out" | null; occurred_at: string; summary: string; person_id: string | null; company_id: string | null; deal_id: string | null; created_by: string; created_at: string }>(
            `insert into crm_activities(workspace_id,id,kind,direction,occurred_at,summary,person_id,company_id,deal_id,created_by)
             values ($1,$2,$3,$4,coalesce($5::timestamptz, now()),$6,$7,$8,$9,$10) returning *`,
            [scope.workspaceId, id, input.kind, input.direction ?? null, input.occurred_at ?? null, input.summary, ids.person, ids.company, ids.deal, scope.actor])).rows[0]!;
          const activity: CrmActivity = {
            id: row.id, kind: row.kind, direction: row.direction, occurredAt: new Date(row.occurred_at).toISOString(), summary: row.summary,
            personId: row.person_id, companyId: row.company_id, dealId: row.deal_id, createdBy: row.created_by, createdAt: new Date(row.created_at).toISOString(),
          };
          return { result: { activity }, changes: [{ verb: "crm.activity.logged", ref: input.about, title: rec.title, after: { title: rec.title, kind: input.kind, activity: id } }] };
        },
      }),
      defineOp({
        // A person removes a logged activity from its record's timeline; the agent logs, it does not delete.
        name: "crm_activity_delete", module: "crm", effect: "write", actors: ["human"], input: CrmActivityDeleteInput,
        handler: async ({ tx, scope }, input) => {
          const r = (await tx.query<{ person_id: string | null; company_id: string | null; deal_id: string | null; summary: string; kind: ActivityKind; direction: "in" | "out" | null; occurred_at: Date }>(
            "delete from crm_activities where workspace_id=$1 and id=$2 returning person_id, company_id, deal_id, summary, kind, direction, occurred_at", [scope.workspaceId, input.activity_id])).rows[0];
          if (!r) return { result: { ok: true as const, removed: false } };
          const ref = r.deal_id ? `crm:deal:${r.deal_id}` : r.person_id ? `crm:person:${r.person_id}` : `crm:company:${r.company_id}`;
          // What was removed, so Undo can log it again (spec 2026-12-02 §1.5).
          const activity = { about: ref, kind: r.kind, direction: r.direction, occurredAt: new Date(r.occurred_at).toISOString(), summary: r.summary };
          return { result: { ok: true as const, removed: true, activity }, changes: [{ verb: "crm.activity.deleted", ref, before: { activity: input.activity_id, summary: r.summary } }] };
        },
      }),
      defineOp({
        name: "crm_attention", module: "crm", effect: "read", actors: ["human", "agent"], input: CrmAttentionInput,
        tool: { description: "Everything in the CRM that needs a look, up to 10 of each: open deals with no next step, a next step overdue, nothing in 14 days (stale), a close date passed; deals closed in 30 days with no reason, won in 30 days with no project; people due a keep-in-touch, and people on an open deal gone cooling or quiet. Each row is a ref, a title and one plain reason. Read it instead of scanning lists." },
        direct: async (scope) => {
          const ws = scope.workspaceId;
          const tasksOn = await moduleReadable(db, ws, tasksManifest, scope.principal);
          const tz = await workspaceTz(db, ws);
          const today = Temporal.Now.plainDateISO(tz).toString();
          const rows = (await db.query<DealRow>(
            `select ${DEAL_COLS} from crm_deals d
               left join crm_companies c on c.workspace_id=d.workspace_id and c.id=d.company_id
               left join crm_people p on p.workspace_id=d.workspace_id and p.id=d.person_id
              where d.workspace_id=$1 and d.deleted_at is null
                and (d.stage not in ('won','lost') or d.closed_at >= now() - interval '30 days')
              order by d.updated_at asc limit 500`, [ws])).rows;
          const deals = await enrichDeals(db, ws, rows, tasksOn);
          const open = deals.filter((d) => !isTerminalStage(d.stage));
          const row = (d: Deal, reason: string): CrmAttentionRow => ({ ref: d.ref, title: d.title, reason });
          const ten = <T>(xs: T[]) => xs.slice(0, 10);
          // Stale: no change, link or logged activity on the deal in 14 days (lastActivityAt holds all three).
          const lastAt = (d: Deal) => Date.parse(d.lastActivityAt);
          const won = deals.filter((d) => d.stage === "won");
          const withProject = new Set(won.length ? (await db.query<{ from_ref: string; to_ref: string }>(
            `select l.from_ref, l.to_ref from entity_links l join projects p on p.workspace_id=l.workspace_id and p.deleted_at is null
                and 'projects:project:' || p.id = case when l.from_ref = any($2::text[]) then l.to_ref else l.from_ref end
              where l.workspace_id=$1 and (l.from_ref = any($2::text[]) or l.to_ref = any($2::text[]))`,
            [ws, won.map((d) => d.ref)])).rows.flatMap((r) => [r.from_ref, r.to_ref]) : []);
          const people = await enrichPeople(db, ws, (await db.query<PersonRow>(
            `select ${PERSON_COLS} from crm_people p left join crm_companies c on c.workspace_id=p.workspace_id and c.id=p.company_id
              where p.workspace_id=$1 and p.deleted_at is null and (p.keep_in_touch_days is not null
                or p.id in (select person_id from crm_deals where workspace_id=$1 and deleted_at is null and stage not in ('won','lost') and person_id is not null))
              order by p.updated_at asc limit 500`, [ws])).rows, false);
          const onOpenDeal = new Set(open.map((d) => d.personId).filter(Boolean));
          const ago = (iso: string) => Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
          return {
            noNextStep: tasksOn ? ten(open.filter((d) => !d.nextStep).map((d) => row(d, "No next step"))) : [],
            nextStepOverdue: tasksOn ? ten(open.filter((d) => d.nextStep?.dueAt && (d.nextStep.dueAllDay ? localDay(d.nextStep.dueAt, tz).toString() < today : Date.parse(d.nextStep.dueAt) < Date.now()))
              .map((d) => row(d, `Next step "${d.nextStep!.title}" is overdue`))) : [],
            stale: ten(open.filter((d) => Date.now() - lastAt(d) > 14 * 86_400_000).map((d) => row(d, `Nothing in ${ago(new Date(lastAt(d)).toISOString())} days`))),
            closeDatePassed: ten(open.filter((d) => d.expectedClose && d.expectedClose < today).map((d) => row(d, `Expected to close ${d.expectedClose}`))),
            closedNoReason: ten(deals.filter((d) => isTerminalStage(d.stage) && !d.closeReason).map((d) => row(d, `${STAGE_LABELS[d.stage]} with no reason`))),
            wonNoProject: ten(won.filter((d) => !withProject.has(d.ref)).map((d) => row(d, "Won with no project"))),
            keepInTouchDue: ten(people.filter((p) => p.keepInTouchDue && p.keepInTouchDue <= today)
              .map((p) => ({ ref: p.ref, title: p.name, reason: p.lastTouchAt ? `Last touch ${ago(p.lastTouchAt)} days ago` : "No touch logged yet" }))),
            goneQuiet: ten(people.filter((p) => onOpenDeal.has(p.id) && (p.engagement === "cooling" || p.engagement === "quiet"))
              .map((p) => ({ ref: p.ref, title: p.name, reason: p.engagement === "cooling" ? "Cooling: fewer touches than the month before" : `Quiet: last touch ${ago(p.lastTouchAt!)} days ago` }))),
          };
        },
      }),
      defineOp({
        name: "crm_match_emails", module: "crm", effect: "read", actors: ["human", "agent"], input: CrmMatchEmailsInput,
        tool: { description: "For up to 50 email addresses (a meeting's attendees): the CRM person with that email, else the company whose domain it is on, else null." },
        direct: async (scope, { emails }) => {
          const ws = scope.workspaceId;
          const lower = emails.map((e) => e.toLowerCase());
          const people = (await db.query<{ id: string; name: string; email: string }>(
            "select id, name, lower(email) as email from crm_people where workspace_id=$1 and deleted_at is null and lower(email) = any($2::text[])", [ws, lower])).rows;
          const domains = [...new Set(lower.map((e) => e.split("@")[1]!))];
          const companies = (await db.query<{ id: string; name: string; domain: string }>(
            "select id, name, lower(domain) as domain from crm_companies where workspace_id=$1 and deleted_at is null and lower(domain) = any($2::text[])", [ws, domains])).rows;
          return {
            matches: lower.map((email) => {
              const p = people.find((x) => x.email === email);
              const c = companies.find((x) => x.domain === email.split("@")[1]);
              return { email, match: p ? { ref: `crm:person:${p.id}`, title: p.name, kind: "person" as const } : c ? { ref: `crm:company:${c.id}`, title: c.name, kind: "company" as const } : null };
            }),
          };
        },
      }),
    ],
    // Open deals' expected close for the calendar's dates layer and workspace_dates (spec 2026-12-01 §3.3).
    dated: async (q, ws, from, to) => {
      const r = await q.query<{ ref: string; title: string; date: string; kind: string }>(
        `select 'crm:deal:'||d.id as ref, d.title, to_char(d.expected_close,'YYYY-MM-DD') as date, 'close' as kind from crm_deals d
          where d.workspace_id=$1 and d.deleted_at is null and d.stage not in ('won','lost') and d.expected_close >= (select ($2::timestamptz at time zone w.timezone)::date from workspaces w where w.id=$1) and d.expected_close < (select ($3::timestamptz at time zone w.timezone)::date from workspaces w where w.id=$1)
          order by d.expected_close limit 200`, [ws, from, to]);
      return r.rows;
    },
    resolveRef: async (q: Db | Tx, ws, type, id, principal) => {
      // A CRM-only agent token gets no next step (task data) here either (Codex review C1, open item closed).
      const tasksOn = await moduleReadable(q, ws, tasksManifest, principal);
      if (type === "company") {
        const row = await loadCompanyRow(q, ws, id);
        if (!row || row.deleted_at) return null;
        const [c] = await enrichCompanies(q, ws, [row], tasksOn);
        const summary = [c!.domain, c!.openDeals > 0 ? `${c!.openDeals} open ${c!.openDeals === 1 ? "deal" : "deals"}` : null].filter(Boolean).join(" · ") || null;
        return { ref: c!.ref, title: c!.name, summary, record: c! };
      }
      if (type === "person") {
        const row = await loadPersonRow(q, ws, id);
        if (!row || row.deleted_at) return null;
        const [p] = await enrichPeople(q, ws, [row], tasksOn);
        const companyLabel = p!.companyName ? (p!.companyDeleted ? `${p!.companyName} (in trash)` : p!.companyName) : null;
        const summary = [p!.jobTitle, companyLabel, p!.email].filter(Boolean).join(" · ") || null;
        return { ref: p!.ref, title: p!.name, summary, record: p! };
      }
      if (type === "deal") {
        const row = await loadDealRow(q, ws, id);
        if (!row || row.deleted_at) return null;
        const [d] = await enrichDeals(q, ws, [row], tasksOn);
        const companyLabel = d!.companyName ? (d!.companyDeleted ? `${d!.companyName} (in trash)` : d!.companyName) : null;
        const moneyLabel = d!.amount !== null && d!.currency ? formatMoney(d!.amount, d!.currency) : null;
        const summary = [companyLabel, STAGE_LABELS[d!.stage], moneyLabel].filter(Boolean).join(" · ");
        return { ref: d!.ref, title: d!.title, summary, record: d! };
      }
      return null;
    },
    search: async (q, ws, query, limit) => {
      const like = escapeLike(query);
      const [companies, people, deals] = await Promise.all([
        q.query<{ id: string; name: string; domain: string | null; notes: string | null; updated_at: string }>(
          `select id, name, domain, notes, updated_at from crm_companies
            where workspace_id=$1 and deleted_at is null
              and (search @@ websearch_to_tsquery('simple', $2) or name ilike $3 or domain ilike $3)
            order by ts_rank(search, websearch_to_tsquery('simple', $2)) desc, updated_at desc limit $4`,
          [ws, query, like, limit],
        ),
        q.query<{ id: string; name: string; email: string | null; job_title: string | null; notes: string | null; updated_at: string }>(
          `select id, name, email, job_title, notes, updated_at from crm_people
            where workspace_id=$1 and deleted_at is null
              and (search @@ websearch_to_tsquery('simple', $2) or name ilike $3 or email ilike $3 or job_title ilike $3)
            order by ts_rank(search, websearch_to_tsquery('simple', $2)) desc, updated_at desc limit $4`,
          [ws, query, like, limit],
        ),
        q.query<{ id: string; title: string; stage: DealStage; amount: string | null; currency: string | null; notes: string | null; updated_at: string }>(
          `select id, title, stage, amount, currency, notes, updated_at from crm_deals
            where workspace_id=$1 and deleted_at is null
              and (search @@ websearch_to_tsquery('simple', $2) or title ilike $3)
            order by ts_rank(search, websearch_to_tsquery('simple', $2)) desc, updated_at desc limit $4`,
          [ws, query, like, limit],
        ),
      ]);
      const hits = [
        ...companies.rows.map((r) => ({ ref: `crm:company:${r.id}`, title: r.name, snippet: r.domain ?? r.notes?.slice(0, 160) ?? null, updatedAt: r.updated_at })),
        ...people.rows.map((r) => ({ ref: `crm:person:${r.id}`, title: r.name, snippet: [r.job_title, r.email].filter(Boolean).join(" · ") || r.notes?.slice(0, 160) || null, updatedAt: r.updated_at })),
        ...deals.rows.map((r) => ({ ref: `crm:deal:${r.id}`, title: r.title, snippet: [STAGE_LABELS[r.stage], r.amount && r.currency ? formatMoney(r.amount, r.currency) : null].filter(Boolean).join(" · ") || r.notes?.slice(0, 160) || null, updatedAt: r.updated_at })),
      ];
      hits.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return hits.slice(0, limit);
    },
  };
}
