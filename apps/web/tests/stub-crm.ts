import type { Request, Route } from "@playwright/test";
import type { ActivityKind, Company, CrmPipelineResult, CrmTimelineItem, Deal, DealStage, OpMap, OpName, Person, View } from "@dayline/contracts";
import { task, type Call } from "./stub-api";

/** CRM records served from memory for UI tests (M9). Stateful where the flows need it: creates, stage moves, next steps. */
export interface StubCrm { deals?: Deal[]; people?: Person[]; companies?: Company[]; timeline?: Record<string, CrmTimelineItem[]>; titles?: Record<string, string>; tasksOff?: boolean; contexts?: Record<string, { title: string; summary: string | null }> }

const now = () => new Date().toISOString();
const OPEN: CrmPipelineResult["stages"][number]["stage"][] = ["lead", "qualified", "proposal", "negotiation"];

export function deal(p: Partial<Deal> & Pick<Deal, "id" | "title">): Deal {
  return {
    ref: `crm:deal:${p.id}`, stage: "lead", amount: null, amountValue: null, currency: null, expectedClose: null, closedAt: null,
    companyId: null, companyName: null, companyDeleted: false, personId: null, personName: null, personDeleted: false,
    notes: null, tags: [], version: 1, createdBy: "human:u1", createdAt: now(), updatedAt: now(), deletedAt: null,
    nextStep: null, lastActivityAt: now(), closeReason: null, closeNote: null, source: null, daysInStage: 0, referredBy: null, ...p,
  };
}
export function person(p: Partial<Person> & Pick<Person, "id" | "name">): Person {
  return {
    ref: `crm:person:${p.id}`, email: null, phone: null, jobTitle: null, companyId: null, companyName: null, companyDeleted: false,
    notes: null, tags: [], version: 1, createdBy: "human:u1", createdAt: now(), updatedAt: now(), deletedAt: null,
    nextStep: null, lastActivityAt: now(), keepInTouchDays: null, lastTouchAt: null, touches90d: 0, engagement: "none", keepInTouchDue: null, ...p,
  };
}
export function company(p: Partial<Company> & Pick<Company, "id" | "name">): Company {
  return {
    ref: `crm:company:${p.id}`, domain: null, notes: null, tags: [], version: 1, createdBy: "human:u1", createdAt: now(), updatedAt: now(),
    deletedAt: null, nextStep: null, lastActivityAt: now(), openDeals: 0, openValue: [], lastTouchAt: null, engagement: "none", relationship: null, ...p,
  };
}

export function crmHandler(init: StubCrm, calls: Call[]) {
  const deals = (init.deals ?? []).map((d) => ({ ...d }));
  const people = (init.people ?? []).map((p) => ({ ...p }));
  const companies = (init.companies ?? []).map((c) => ({ ...c }));
  const timeline: Record<string, CrmTimelineItem[]> = { ...(init.timeline ?? {}) };
  const views = new Map<string, View>();
  let n = 1;
  const all = () => [...deals, ...people, ...companies];
  const findCompany = (name?: string) => {
    if (!name) return null;
    let c = companies.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!c) { c = company({ id: `co_new${n++}`, name }); companies.push(c); }
    return c;
  };
  const pipeline = (): CrmPipelineResult => {
    const open = deals.filter((d) => OPEN.some((s) => s === d.stage) && !d.deletedAt);
    const totals = (ds: Deal[]) => {
      const m = new Map<string, number>();
      for (const d of ds) if (d.currency && d.amountValue != null) m.set(d.currency, (m.get(d.currency) ?? 0) + d.amountValue);
      return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, v]) => ({ currency, amount: v.toFixed(2), amountValue: v }));
    };
    const stages = OPEN.map((stage) => ({ stage, count: open.filter((d) => d.stage === stage).length, totals: totals(open.filter((d) => d.stage === stage)), weighted: [], avgDays: null }));
    const currencies = [...new Set(stages.flatMap((s) => s.totals.map((t) => t.currency)))].sort();
    return {
      timezone: "America/Toronto", stages,
      series: currencies.map((c) => ({ currency: c, values: stages.map((s) => s.totals.find((t) => t.currency === c)?.amountValue ?? 0) })),
      openTotals: totals(open),
      wonThisMonth: { month: now().slice(0, 7), count: deals.filter((d) => d.stage === "won").length, totals: [] },
      ...(init.tasksOff ? {} : { noNextStepCount: open.filter((d) => !d.nextStep).length }),
      closingSoon: [],
      weightedTotals: [], reasons: { won: [], lost: [] }, periodDays: 90,
      winRate: (() => { const won = deals.filter((d) => d.stage === "won").length, lost = deals.filter((d) => d.stage === "lost").length; return { won, lost, rate: won + lost ? won / (won + lost) : null, percent: won + lost ? Math.round((won * 100) / (won + lost)) : null }; })(),
    };
  };

  /** Handles a CRM request (and the cross-module ones the CRM flows rely on); false when it isn't one. */
  return async (path: string, req: Request, route: Route): Promise<boolean> => {
    const m = path.match(/\/ops\/([a-z_]+)$/);
    if (!m || req.method() !== "POST") return false;
    const op = m[1]!;
    const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
    // Each reply is typed against the operation's result (OpMap), so a fixture can't drift from the server's shape.
    const reply = <K extends OpName>(_op: K, result: OpMap[K]["output"]) => route.fulfill({ json: result }).then(() => true);
    if (op === "crm_list") {
      const q = String(body.query ?? "").toLowerCase();
      const keep = <R extends Deal | Person | Company>(list: R[]) => list.filter((r) => !!r.deletedAt === !!body.in_trash)
        .filter((r) => !q || ("title" in r ? r.title : r.name).toLowerCase().includes(q))
        .filter((r) => !body.company_id || ("companyId" in r && r.companyId === body.company_id));
      return reply("crm_list", body.kind === "deal" ? { kind: "deal", items: keep(deals) } : body.kind === "person" ? { kind: "person", items: keep(people) } : { kind: "company", items: keep(companies) });
    }
    if (op === "crm_pipeline") return reply("crm_pipeline", pipeline());
    if (op === "crm_attention") return reply("crm_attention", { noNextStep: [], nextStepOverdue: [], stale: [], closeDatePassed: [], closedNoReason: [], wonNoProject: [], keepInTouchDue: [], goneQuiet: [] });
    if (op === "crm_timeline") return reply("crm_timeline", { ref: String(body.ref), items: timeline[String(body.ref)] ?? [] });
    // A timeline record unfolds with its title and summary only; the server sends its record too, which these screens don't read.
    if (op === "workspace_get_context" && init.contexts?.[String(body.ref)]) return reply("workspace_get_context", { ref: String(body.ref), found: true, ...init.contexts[String(body.ref)]!, record: null, linked: [] });
    if (op === "workspace_get_context" && String(body.ref).startsWith("crm:")) {
      const r = all().find((x) => x.ref === body.ref && !x.deletedAt);
      return reply("workspace_get_context", r ? { ref: r.ref, found: true, title: "title" in r ? r.title : r.name, summary: null, record: r, linked: [] } : { ref: String(body.ref), found: false, note: `${String(body.ref)} does not exist, or its module is turned off` });
    }
    if (op.startsWith("crm_") || op === "views_create" || op === "tasks_create" || op === "tasks_update" || op === "workspace_link") calls.push({ method: "POST", path, body });
    if (op === "crm_deal_create") {
      const c = findCompany(body.company_name as string | undefined);
      const d = deal({ id: `dl_new${n++}`, title: String(body.title), stage: (body.stage as DealStage) ?? "lead", companyId: c?.id ?? null, companyName: c?.name ?? null,
        amount: (body.amount as string) ?? null, amountValue: body.amount ? Number(body.amount) : null, currency: (body.currency as string) ?? null });
      deals.unshift(d);
      return reply("crm_deal_create", { deal: d });
    }
    if (op === "crm_company_create") {
      const domain = (body.domain as string | undefined) ?? null;
      const taken = domain ? companies.find((x) => x.domain === domain) : undefined;
      if (taken) return route.fulfill({ status: 409, json: { error: { code: "CONFLICT_STATE", message: "A company with that domain already exists.", details: { existing_ref: taken.ref } } } }).then(() => true);
      const c = company({ id: `co_new${n++}`, name: String(body.name), domain });
      companies.unshift(c);
      return reply("crm_company_create", { company: c });
    }
    if (op === "crm_person_create") {
      const c = findCompany(body.company_name as string | undefined);
      const p = person({ id: `pe_new${n++}`, name: String(body.name), email: (body.email as string) ?? null, companyId: c?.id ?? null, companyName: c?.name ?? null });
      people.unshift(p);
      return reply("crm_person_create", { person: p });
    }
    if (op === "crm_deal_update") {
      const d = deals.find((x) => x.id === body.deal_id)!;
      const stage = (body.stage as DealStage | undefined) ?? d.stage;
      const closed = stage === "won" || stage === "lost";
      // As the server does: a reason is kept on a closed deal only; reopening clears it.
      Object.assign(d, { stage, version: d.version + 1, updatedAt: now(), closeReason: closed ? (body.close_reason as Deal["closeReason"]) ?? (stage === d.stage ? d.closeReason : null) : null });
      return reply("crm_deal_update", { deal: d });
    }
    // Trash and back (spec 2026-12-02 §1): a record keeps its ref, gets deletedAt and a new version.
    if (op === "crm_delete" || op === "crm_restore") {
      const r = all().find((x) => x.ref === body.ref)!;
      Object.assign(r, { deletedAt: op === "crm_delete" ? now() : null, version: r.version + 1 });
      const kind = r.ref.split(":")[1] as "person" | "company" | "deal";
      return reply(op, { ref: r.ref, kind, record: r });
    }
    if (op === "crm_activity_delete") {
      for (const [ref, items] of Object.entries(timeline)) {
        const i = items.findIndex((x) => x.ref === `crm:activity:${String(body.activity_id)}`);
        if (i < 0) continue;
        const [it] = items.splice(i, 1);
        return reply("crm_activity_delete", { ok: true, removed: true, activity: { about: ref, kind: it!.activityKind ?? "note", direction: null, occurredAt: it!.at, summary: it!.title } });
      }
      return reply("crm_activity_delete", { ok: true, removed: false });
    }
    if (op === "crm_log_activity") {
      const id = `act_new${n++}`;
      const at = String(body.occurred_at ?? now());
      timeline[String(body.about)] = [{ ref: `crm:activity:${id}`, type: "crm:activity", title: String(body.summary), summary: null, at, via: [], activityKind: body.kind as ActivityKind }, ...(timeline[String(body.about)] ?? [])];
      return reply("crm_log_activity", { activity: { id, ref: `crm:activity:${id}`, kind: body.kind as ActivityKind, summary: String(body.summary), occurredAt: at, direction: null, personId: null, companyId: null, dealId: null, createdBy: "human:u1", createdAt: now() } as never });
    }
    if (op === "tasks_create" && Array.isArray(body.links)) {
      const link = (body.links as { ref: string }[]).find((l) => l.ref.startsWith("crm:"));
      const r = link && all().find((x) => x.ref === link.ref);
      if (r) {
        const id = `tsk_new${n++}`;
        const step = { ref: `tasks:task:${id}`, title: String(body.title), dueAt: null, dueAllDay: false, version: 1 };
        r.nextStep = step;
        timeline[r.ref] = [{ ref: step.ref, type: "tasks:task", title: step.title, summary: null, at: now(), via: [], status: "open", version: 1 }, ...(timeline[r.ref] ?? [])];
        return reply("tasks_create", { task: task({ id, title: step.title }) });
      }
      return false;
    }
    if (op === "tasks_update" && body.status === "done") {
      const r = all().find((x) => x.nextStep?.ref === `tasks:task:${body.task_id}`);
      if (r) { r.nextStep = null; return reply("tasks_update", { task: task({ id: String(body.task_id), title: "", status: "done" }) }); }
      return false;
    }
    if (op === "views_create") {
      const v: View = { id: "v_new", ref: "views:view:v_new", title: String(body.title), program: String(body.program), pinned: false, version: 1, createdBy: "human:u1", createdAt: now(), updatedAt: now() };
      views.set(v.id, v);
      return reply("views_create", { view: v });
    }
    if (op === "views_get" && views.has(String(body.view_id))) return reply("views_get", { view: views.get(String(body.view_id))! });
    if (op === "workspace_link" && String(body.from).startsWith("crm:")) {
      const to = String(body.to);
      timeline[String(body.from)] = [{ ref: to, type: to.split(":").slice(0, 2).join(":"), title: String(init.titles?.[to] ?? to), summary: null, at: now(), via: [] }, ...(timeline[String(body.from)] ?? [])];
      return reply("workspace_link", { ok: true, created: true });
    }
    return false;
  };
}
