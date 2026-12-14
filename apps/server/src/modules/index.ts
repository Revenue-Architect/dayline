import { MANIFESTS, tasksManifest } from "@dayline/contracts";
import type { Db } from "../db/pool.js";
import { Links } from "../core/links.js";
import { OperationRunner, gatherReaders, type OpChange, type ServerModule } from "../core/operations.js";
import { moduleEnabled } from "../core/module-state.js";
import type { InboxService } from "./inbox/service.js";
import { inboxModule } from "./inbox/module.js";
import { insertTask, tasksModule } from "./tasks/module.js";
import { notesModule } from "./notes/module.js";
import { workspaceModule } from "./workspace/module.js";
import { calendarModule } from "./calendar/module.js";
import { viewsModule } from "./views/module.js";
import { appsModule } from "./apps/module.js";
import { integrationsModule } from "./integrations/module.js";
import type { IntegrationsService } from "./integrations/service.js";
import { crmModule } from "./crm/module.js";
import { projectsModule } from "./projects/module.js";
import { financeModule } from "./finance/module.js";
import type { McpApps } from "../core/mcp-apps.js";
import type { CalendarService } from "./calendar/service.js";
import type { Platform } from "../core/platform.js";

/**
 * The static module list (architecture §D.5, §D.6). Adding a module = one file under modules/<id>/,
 * its manifest in @dayline/contracts, and one line here. Nothing under runtime/ changes.
 */

export function createPlatform(db: Db, inbox: InboxService, onChange?: (workspaceId: string, module: string, change: OpChange, actor: string) => void, calendar?: CalendarService, mcpApps?: McpApps, integrations?: IntegrationsService): Platform {
  let modules: ServerModule[] = [];
  const links = new Links(() => modules);
  let runner: OperationRunner | null = null;
  // Busy time and dates from every module, for Calendar's free time and load and the dates layer (spec 2026-12-01 §3.3, D11).
  const readers = gatherReaders(() => modules);
  modules = [inboxModule(inbox, db, links), tasksModule(links), notesModule(), calendarModule(() => calendar ?? null, inbox, db, () => readers), viewsModule(() => (runner ? { known: inbox.buttonOperations!, effect: inbox.operationEffect! } : null)), appsModule(() => mcpApps ?? null), integrationsModule(() => integrations ?? null, inbox), crmModule(db, links), projectsModule(db, links), financeModule(db, links), workspaceModule(db, () => modules, links, () => runner!, () => readers, { integrations, mcpApps, inbox })];
  checkModules(modules);
  runner = new OperationRunner(db, modules, onChange);
  // Server program validation and the web's catalog follow one rule: what generated UI may run for a person (ADR-031).
  inbox.buttonOperations = (name) => runner!.personOps().some((o) => o.name === name);
  inbox.operationEffect = (name) => runner!.personOps().find((o) => o.name === name)?.effect ?? null;
  // "Track it" on a commitment card creates a task linked to the card (ADR-029), when Tasks is on: Tasks' changes, in the card's transaction.
  inbox.setTracker(async (tx, scope, card) => {
    if (!(await moduleEnabled(tx, scope.workspaceId, tasksManifest))) return [];
    const { changes } = await insertTask(tx, scope, links, { title: card.title, notes: card.summary ?? undefined, links: [{ ref: `inbox:card:${card.id}`, kind: "source" }] });
    return changes.map((c) => ({ ...c, module: "tasks" }));
  });
  // The Reconnect card goes through the operation path like any other card write.
  if (calendar) { calendar.ops = runner; calendar.readers = readers; }
  return { modules, links, runner };
}

/** Boot checks: a bad module list stops the start instead of failing later in front of a person or an agent. */
export function checkModules(modules: ServerModule[]) {
  const ids = new Set<string>();
  const ops = new Set<string>();
  for (const m of modules) {
    if (ids.has(m.manifest.id)) throw new Error(`duplicate module id ${m.manifest.id}`);
    ids.add(m.manifest.id);
    for (const e of m.manifest.entities) if (!e.type.startsWith(`${m.manifest.id}:`)) throw new Error(`${m.manifest.id}: entity type ${e.type} must start with "${m.manifest.id}:"`);
    for (const o of m.operations) {
      if (ops.has(o.name)) throw new Error(`duplicate operation ${o.name}`);
      if (o.module !== m.manifest.id || !(o.name.startsWith(`${m.manifest.id}_`) || (m.manifest.id === "workspace" && o.name.startsWith("watch_")))) throw new Error(`operation ${o.name} must belong to and be prefixed by ${m.manifest.id}`);
      if (!o.handler && !o.direct) throw new Error(`operation ${o.name} has no handler`);
      ops.add(o.name);
    }
  }
  for (const m of modules) for (const d of m.manifest.dependsOn) if (!ids.has(d)) throw new Error(`${m.manifest.id} depends on unknown module ${d}`);
  const seen = new Set<string>(); const stack = new Set<string>();
  const visit = (id: string) => {
    if (stack.has(id)) throw new Error(`module dependency cycle through ${id}`);
    if (seen.has(id)) return;
    stack.add(id);
    for (const d of modules.find((x) => x.manifest.id === id)?.manifest.dependsOn ?? []) visit(d);
    stack.delete(id); seen.add(id);
  };
  for (const m of modules) visit(m.manifest.id);
  // The web shows what the shared manifests list; every one of them must exist on the server.
  for (const man of MANIFESTS) if (!ids.has(man.id)) throw new Error(`manifest ${man.id} has no server module`);
}
