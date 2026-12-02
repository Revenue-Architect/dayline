import type { Request, Route } from "@playwright/test";
import type { Invoice, Milestone, OpMap, OpName, PlanTask, Project } from "@dayline/contracts";
import type { Call } from "./stub-api";

/**
 * Projects and invoices served from memory for UI tests (finding A9 of the 2026-11-30 spec: these screens had none).
 * Only what the create flows need: list, create, read by ref, delete.
 */
const now = () => new Date().toISOString();
const amt = (cents: number) => ({ amount: (cents / 100).toFixed(2), amountValue: cents / 100 });

export function phase(m: Partial<Milestone> & Pick<Milestone, "id" | "title">): Milestone {
  return { dueDate: null, doneAt: null, position: 0, startDate: null, billAmount: null, billCurrency: null, tasks: { open: 0, done: 0 }, ...m };
}
export function planTask(t: Partial<PlanTask> & Pick<PlanTask, "id" | "title">): PlanTask {
  return { ref: `tasks:task:${t.id}`, status: "open", dueAt: null, dueAllDay: false, estimateMinutes: null, actualMinutes: null, waitingOn: null, blocked: false, version: 1, milestoneId: null, completedAt: null, plannedAt: null, ...t };
}
export function project(p: Partial<Project> & Pick<Project, "id" | "name">): Project {
  return {
    ref: `projects:project:${p.id}`, status: "active", health: null, startDate: null, targetDate: null, completedAt: null, summary: null, tags: [],
    version: 1, createdBy: "human:u1", createdAt: now(), updatedAt: now(), deletedAt: null, milestones: [], progress: { open: 0, done: 0 }, nextMilestone: null,
    signal: { level: "on_track", reasons: [] }, currentPhase: null, client: null, hours: null, nextTask: null, ...p,
  };
}
/** Projects and their plan tasks for a test; stateful for phase completion and moving tasks between phases. */
export interface StubWork { projects?: Project[]; planTasks?: PlanTask[] }

export function workHandler(calls: Call[], init: StubWork = {}) {
  const projects: Project[] = (init.projects ?? []).map((p) => ({ ...p, milestones: p.milestones.map((m) => ({ ...m })) }));
  const planTasks: PlanTask[] = (init.planTasks ?? []).map((t) => ({ ...t }));
  // Phase counts and the current phase follow the tasks and done marks, as the server's enrich does.
  const fresh = (p: Project): Project => {
    const own = planTasks;
    const ms = p.milestones.map((m) => ({ ...m, tasks: { open: own.filter((t) => t.milestoneId === m.id && t.status === "open").length, done: own.filter((t) => t.milestoneId === m.id && t.status === "done").length } }));
    const cur = ms.find((m) => !m.doneAt) ?? null;
    return { ...p, milestones: ms, currentPhase: cur, nextMilestone: cur };
  };
  const invoices: Invoice[] = [];
  let n = 1;
  return async (path: string, req: Request, route: Route): Promise<boolean> => {
    const m = /\/ops\/([a-z_]+)$/.exec(path);
    if (!m || req.method() !== "POST") return false;
    const op = m[1] as OpName;
    const body = (req.postDataJSON() ?? {}) as Record<string, any>;
    const reply = <K extends OpName>(_op: K, result: OpMap[K]["output"]) => route.fulfill({ json: result }).then(() => true);
    if (op.startsWith("projects_") || op.startsWith("finance_")) calls.push({ method: "POST", path, body });
    if (op === "projects_list") return reply("projects_list", { items: projects.filter((p) => !p.deletedAt).map(fresh) });
    if (op === "projects_plan") {
      const p = fresh(projects.find((x) => x.id === body.project_id)!);
      return reply("projects_plan", { project: p, phases: p.milestones.map((phase) => ({ phase, tasks: planTasks.filter((t) => t.milestoneId === phase.id) })),
        unphased: planTasks.filter((t) => !t.milestoneId), dueThisWeek: [] });
    }
    if (op === "projects_milestone_delete") {
      const p = projects.find((x) => x.milestones.some((m) => m.id === body.milestone_id))!;
      p.milestones = p.milestones.filter((m) => m.id !== body.milestone_id);
      for (const t of planTasks) if (t.milestoneId === body.milestone_id) t.milestoneId = null;
      return reply("projects_milestone_delete", { project: fresh(p) });
    }
    if (op === "projects_milestone_add") {
      const p = projects.find((x) => x.id === body.project_id)!;
      const id = `ms_new${n++}`;
      p.milestones.push(phase({ id, title: body.title, position: p.milestones.length, startDate: body.start_date ?? null, dueDate: body.due_date ?? null }));
      return reply("projects_milestone_add", { project: fresh(p), milestone_id: id });
    }
    if (op === "projects_milestone_update") {
      const p = projects.find((x) => x.milestones.some((m) => m.id === body.milestone_id))!;
      const m = p.milestones.find((x) => x.id === body.milestone_id)!;
      if (body.done !== undefined) m.doneAt = body.done ? now() : null;
      if (typeof body.position === "number") {
        const order = p.milestones.filter((x) => x.id !== m.id).sort((a, b) => a.position - b.position);
        order.splice(body.position, 0, m);
        order.forEach((x, i) => { x.position = i; });
        p.milestones = order;
      }
      p.version++;
      const next = p.milestones.find((x) => x.position > m.position && !x.doneAt);
      return reply("projects_milestone_update", { project: fresh(p), ...(body.done ? { open_tasks: planTasks.filter((t) => t.milestoneId === m.id && t.status === "open").length, next_milestone_id: next?.id ?? null } : {}) });
    }
    if (op === "projects_phase_assign") {
      for (const t of planTasks) if ((body.task_ids as string[]).includes(t.id)) t.milestoneId = body.milestone_id;
      return reply("projects_phase_assign", { ok: true, moved: (body.task_ids as string[]).length });
    }
    if (op === "projects_create") {
      const id = `pr_new${n++}`;
      const milestones = (body.milestones ?? []).map((x: { title: string }, i: number) => phase({ id: `ms_${id}_${i}`, title: x.title, position: i }));
      const p = project({ id, name: body.name, status: body.status ?? "active", health: body.health ?? null, startDate: body.start_date ?? null, targetDate: body.target_date ?? null, summary: body.summary ?? null, milestones, nextMilestone: milestones[0] ?? null });
      projects.unshift(p);
      return reply("projects_create", { project: p });
    }
    if (op === "projects_delete") {
      const p = projects.find((x) => x.id === body.project_id)!;
      p.deletedAt = now();
      return reply("projects_delete", { project: p });
    }
    if (op === "finance_summary") return reply("finance_summary", { timezone: "America/Toronto", month: now().slice(0, 7), currencies: [], drafts: invoices.filter((i) => i.status === "draft").length, overdueCount: 0 });
    if (op === "finance_list") return reply("finance_list", body.kind === "invoice" ? { kind: "invoice", items: [...invoices] } as never : { kind: "expense", items: [] } as never);
    if (op === "finance_invoice_create") {
      const id = `inv_new${n++}`;
      const lines = (body.lines ?? []).map((l: { description: string; quantity: string; unit_price: string }, i: number) => {
        const cents = Math.round(Number(l.quantity) * Number(l.unit_price) * 100);
        return { id: `ln_${i}`, description: l.description, quantity: l.quantity, unitPrice: l.unit_price, lineTotal: (cents / 100).toFixed(2), position: i, cents };
      });
      const sub = lines.reduce((s: number, l: { cents: number }) => s + l.cents, 0);
      const inv: Invoice = {
        id, ref: `finance:invoice:${id}`, number: `INV-${String(invoices.length + 1).padStart(4, "0")}`, status: "draft", billTo: body.bill_to ?? null,
        issueDate: null, dueDate: body.due_date ?? null, currency: body.currency, taxRate: body.tax_rate ?? "0", notes: null, sentAt: null, paidAt: null, voidedAt: null,
        version: 1, createdBy: "human:u1", createdAt: now(), updatedAt: now(), subtotal: amt(sub), tax: amt(0), total: amt(sub), paid: amt(0), balance: amt(sub),
        overdue: false, actions: [], lines: lines.map(({ cents: _c, ...l }: { cents: number }) => l) as never, payments: [],
      };
      invoices.unshift(inv);
      return reply("finance_invoice_create", { invoice: inv });
    }
    if (op === "finance_invoice_delete") {
      invoices.splice(invoices.findIndex((i) => i.id === body.invoice_id), 1);
      return reply("finance_invoice_delete", { deleted: String(body.invoice_id) });
    }
    if (op === "workspace_get_context" && /^(projects:project|finance:invoice):/.test(String(body.ref))) {
      const r = [...projects, ...invoices].find((x) => x.ref === body.ref && !("deletedAt" in x && x.deletedAt));
      return reply("workspace_get_context", r ? { ref: r.ref, found: true, title: "name" in r ? r.name : r.number, summary: null, record: r, linked: [] } as never : { ref: String(body.ref), found: false, note: "gone" } as never);
    }
    return false;
  };
}
