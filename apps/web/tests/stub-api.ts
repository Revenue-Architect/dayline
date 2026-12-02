import type { Page, Locator, Route } from "@playwright/test";
import { crmHandler, type StubCrm } from "./stub-crm";
import { workHandler, type StubWork } from "./stub-work";
import { MANIFESTS, type CalendarAccount, type CalendarEvent, type CalendarUnavailable, type Card, type DatedItem, type DayLoad, type OAuthClientInfo, type OpMap, type OpName, type Task, type View } from "@dayline/contracts";

/**
 * Serves one operation's result, typed against OpMap: a fixture that drifts from what the server returns fails the
 * test typecheck. Error responses (an HTTP status and an error body) are fulfilled directly instead.
 */
export function opReply<K extends OpName>(route: Route, _op: K, result: OpMap[K]["output"]) {
  return route.fulfill({ json: result });
}

export interface StubCalendar {
  client?: Partial<OAuthClientInfo>;
  accounts?: CalendarAccount[];
  calendars?: Record<string, { id: string; summary: string; primary: boolean }[]>;
  events?: CalendarEvent[];
  unavailable?: CalendarUnavailable[];
  /** calendar_load days and workspace_dates items (spec 2026-12-01 §3.3). */
  load?: DayLoad[];
  dates?: DatedItem[];
  startRedirectUrl?: string;
}

/** A synthetic card for UI tests (no server, no real data). */
export function card(p: Partial<Card> & Pick<Card, "id" | "kind" | "title">): Card {
  const now = new Date().toISOString();
  return {
    workspaceId: "ws1", state: "open", resolution: null, dismissReason: null, dedupeKey: `test:${p.id}`, version: 1, summary: null, body: null,
    priority: "normal", dueAt: null, expiresAt: null, snoozedUntil: null, resolvedAt: null, source: {}, onApprove: null, actions: [],
    executionOutcome: null, approvedAt: null, links: [], createdBy: "agent:test", createdAt: now, updatedAt: now, writtenAt: p.kind === "report" || p.kind === "briefing" ? now : null, ...p,
  } as Card;
}

/** A synthetic task, with the server's defaults for every field a test doesn't set. */
export function task(p: Partial<Task> & Pick<Task, "id" | "title">): Task {
  const now = new Date().toISOString();
  return {
    ref: `tasks:task:${p.id}`, notes: null, dueAt: null, dueAllDay: false, status: "open", assignee: "person", priority: null, tags: [], parentId: null,
    owner: null, externalRef: null, reminderAt: null, deletedAt: null, plannedAt: null, estimateMinutes: null, actualMinutes: null, recurrence: null, waitingOn: null, blockedBy: [], blocked: false, version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, ...p,
  };
}

export interface Call { method: string; path: string; body: Record<string, unknown> }

/** A runtime that declares the parity operations (report §3.3): sessions, turn control, files, models and slash commands. */
const PARITY_CAPS = [
  { id: "chat.sessions", version: 1, ops: ["list", "create", "rename", "delete"] },
  { id: "chat.turn_control", version: 1, ops: ["interrupt", "queue.single_coalesced"] },
  { id: "files", version: 1, ops: ["upload.binary"] },
  { id: "models", version: 1, ops: ["list", "switch.session", "effort.session"] },
  { id: "chat.messaging", version: 1, ops: ["send", "commands.list"] },
  { id: "chat.history", version: 1, ops: ["read", "search"] },
];

/**
 * Serves the app's API from memory so screens can be driven without the Dayline server: one signed-in
 * owner, the given cards, no runtime. Records every write so tests can check what was sent and when.
 */
export async function stubApi(
  page: Page,
  cards: Card[],
  opts: { agent?: boolean; off?: string[]; tasks?: Task[]; parity?: boolean; pageSize?: number; sessions?: { id: string; title: string | null; lastActivityAt: string | null; preview?: string | null }[]; calendar?: StubCalendar; work?: StubWork; views?: View[]; search?: { ref: string; title: string; snippet: string | null; updatedAt: string; module: string }[]; crm?: StubCrm } = {},
): Promise<Call[]> {
  const calls: Call[] = [];
  // Tasks created through the stub are listed and readable afterwards, like the server's.
  const createdTasks: Task[] = [];
  const crm = crmHandler(opts.crm ?? {}, calls);
  const work = workHandler(calls, opts.work);
  const byId = new Map(cards.map((c) => [c.id, c]));
  const chatSessions = opts.agent
    ? (opts.sessions ? opts.sessions.map((s) => ({ ...s })) : [{ id: "s1", title: "Test chat", lastActivityAt: new Date().toISOString(), preview: null }])
    : [];
  let nextSessionNum = chatSessions.length + 1;
  let calClient: OAuthClientInfo = {
    provider: "google",
    configured: false,
    clientId: null,
    redirectUri: "http://127.0.0.1:5173/api/oauth/google/callback",
    ...opts.calendar?.client,
  };
  const calAccounts: CalendarAccount[] = (opts.calendar?.accounts ?? []).map((a) => ({ ...a, calendars: [...a.calendars] }));
  const calLists = opts.calendar?.calendars ?? {};
  await page.addInitScript(() => {
    const Orig = window.EventSource;
    const list: EventSource[] = [];
    (window as unknown as { __dlStreams?: EventSource[] }).__dlStreams = list;
    window.EventSource = class extends Orig {
      constructor(url: string | URL, init?: EventSourceInit) { super(url, init); list.push(this); }
    };
  });
  await page.route("**/healthz", (r) => r.fulfill({ json: { ok: true, version: "test" } }));
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (await crm(path, req, route)) return;
    if (await work(path, req, route)) return;
    if (path === "/api/me") return route.fulfill({ json: { user: { id: "u1", email: "owner@test.local", name: "Owner", timezone: null }, workspaces: [{ id: "ws1", name: "Test", timezone: "America/Toronto", role: "owner" }], csrf: "t" } });
    if (path === "/api/stream") return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: "event: hello\ndata: {}\n\n" });
    if (path.endsWith("/runtime")) return route.fulfill({ json: opts.agent ? { configured: true, type: "talon", health: { state: "up", latencyMs: 5, version: "test" }, capabilities: opts.parity ? PARITY_CAPS : [], connection: { mode: "local", baseUrl: "https://127.0.0.1:19880", credential: "device", deviceId: "dayline-ws1", fingerprint: null, refused: false }, canConnectLocal: true } : { configured: false, canConnectLocal: false } });
    if (path.endsWith("/runtime/connect") && req.method() === "POST") {
      calls.push({ method: "POST", path, body: req.postDataJSON() });
      return route.fulfill({ json: { configured: true, type: "talon", health: { state: "up", latencyMs: 9, version: "bridge-v1" }, connection: { mode: "paired", baseUrl: "https://laptop.example.ts.net:19880", credential: "device", deviceId: "dayline-ws1", fingerprint: "ab".repeat(32), refused: false } } });
    }
    if (path.endsWith("/agent/run")) return route.fulfill({ json: { working: [], last: null } });
    if (path.endsWith("/agent/profile")) return route.fulfill({ json: { profile: { type: "talon", name: "Talon", backend: "openai-agents", model: "deepseek-flash" } } });
    if (path.endsWith("/ws1/health")) return route.fulfill({ json: { version: "0.1.0-test", migrations: { latest: "0005_card_notified.sql", count: 5 }, runtime: opts.agent ? { type: "talon", label: "Talon", status: "connected", compatibility: "untested", detected_version: "bridge-v1", bridge_protocol: 1, last_error: null, health: { state: "up", latencyMs: 5, version: "bridge-v1" } } : null } });
    if (path.endsWith("/mcp-tokens") && req.method() === "GET") return route.fulfill({ json: { tokens: [] } });
    if (path.endsWith("/chat/commands")) return route.fulfill({ json: { commands: [{ name: "status", description: "Show the agent's status" }, { name: "usage", description: "Token usage" }, { name: "backup", description: "Back up", admin: true }] } });
    if (path.match(/\/chat\/sessions\/[^/]+\/model$/)) {
      if (req.method() === "POST") { calls.push({ method: "POST", path, body: req.postDataJSON() }); return route.fulfill({ json: { ok: true } }); }
      return route.fulfill({ json: { models: { active: "flash", models: [{ id: "flash", name: "DeepSeek Flash", provider: "litellm" }, { id: "pro", name: "DeepSeek Pro", provider: "litellm" }] }, effort: { active: "medium", levels: ["low", "medium", "high"] } } });
    }
    if (path.endsWith("/integrations") && req.method() === "GET") return route.fulfill({ json: { client: calClient, accounts: calAccounts } });
    if (path.endsWith("/integrations/google/client") && req.method() === "PUT") {
      const body = (req.postDataJSON() ?? {}) as { client_id: string; client_secret: string };
      calls.push({ method: "PUT", path, body });
      calClient = { ...calClient, configured: true, clientId: body.client_id };
      return route.fulfill({ json: { client: calClient, accounts: calAccounts } });
    }
    if (path.endsWith("/integrations/google/start") && req.method() === "POST") {
      calls.push({ method: "POST", path, body: (req.postDataJSON() ?? {}) as Record<string, unknown> });
      return route.fulfill({ json: { redirectUrl: opts.calendar?.startRedirectUrl ?? "/settings?calendar=connected" } });
    }
    const calListM = path.match(/\/integrations\/([^/]+)\/calendars$/);
    if (calListM && req.method() === "GET") {
      const id = decodeURIComponent(calListM[1]!);
      return route.fulfill({ json: { calendars: calLists[id] ?? [{ id: "primary", summary: "Primary", primary: true }] } });
    }
    if (calListM && req.method() === "PUT") {
      const id = decodeURIComponent(calListM[1]!);
      const body = (req.postDataJSON() ?? {}) as { calendars: string[] };
      calls.push({ method: "PUT", path, body });
      const acc = calAccounts.find((a) => a.id === id);
      if (acc) acc.calendars = [...body.calendars];
      return route.fulfill({ json: { account: acc } });
    }
    const accDelM = path.match(/\/integrations\/([^/]+)$/);
    if (accDelM && req.method() === "DELETE") {
      const id = decodeURIComponent(accDelM[1]!);
      calls.push({ method: "DELETE", path, body: {} });
      const idx = calAccounts.findIndex((a) => a.id === id);
      if (idx !== -1) calAccounts.splice(idx, 1);
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith("/ops/calendar_list_events") && req.method() === "POST") {
      calls.push({ method: "POST", path, body: (req.postDataJSON() ?? {}) as Record<string, unknown> });
      if (opts.off?.includes("calendar")) {
        return route.fulfill({ status: 403, json: { error: { code: "MODULE_DISABLED", message: "The calendar module is turned off." } } });
      }
      return opReply(route, "calendar_list_events", { events: opts.calendar?.events ?? [], unavailable: opts.calendar?.unavailable ?? [], connected: calAccounts.length > 0 });
    }
    // The planner's reads (spec 2026-12-01 §3.3): no load, no dates, and the next free half hour from now.
    if (path.endsWith("/ops/calendar_load")) return opReply(route, "calendar_load", { days: opts.calendar?.load ?? [], timezone: "America/Toronto", unavailable: [] });
    if (path.endsWith("/ops/workspace_dates")) return opReply(route, "workspace_dates", { dates: opts.calendar?.dates ?? [] });
    if (path.endsWith("/ops/calendar_find_free_time")) {
      calls.push({ method: "POST", path, body: (req.postDataJSON() ?? {}) as Record<string, unknown> });
      const start = new Date(Math.ceil(Date.now() / 900_000) * 900_000).toISOString();
      return opReply(route, "calendar_find_free_time", { slots: [{ start, end: new Date(Date.parse(start) + 3_600_000).toISOString() }], timezone: "America/Toronto", unavailable: [] });
    }
    if (path.endsWith("/ops/workspace_search")) {
      const query = String((req.postDataJSON() as { query?: string }).query ?? "").toLowerCase();
      return opReply(route, "workspace_search", { results: (opts.search ?? []).filter((h) => h.title.toLowerCase().includes(query)) });
    }
    // A record's activity panel (FR-AI-2): a read, so it isn't a write the tests count.
    if (path.endsWith("/ops/workspace_activity")) return opReply(route, "workspace_activity", { ref: (req.postDataJSON() as { ref: string }).ref, found: true, actions: [], openCards: [] });
    // A card's or task's links from other records (a read, not a counted write).
    // The card or task as the server resolves it (title, summary, record), or that it isn't there.
    if (path.endsWith("/ops/workspace_get_context") && /^(inbox:card|tasks:task):/.test(String((req.postDataJSON() as { ref?: string }).ref))) {
      const ref = (req.postDataJSON() as { ref: string }).ref;
      const id = ref.split(":").slice(2).join(":");
      const record = ref.startsWith("inbox:card:") ? byId.get(id) : [...(opts.tasks ?? []), ...createdTasks].find((t) => t.id === id);
      return opReply(route, "workspace_get_context", record
        ? { ref, found: true, title: record.title, summary: "summary" in record ? record.summary : null, record, linked: [] }
        : { ref, found: false, note: `${ref} does not exist, or its module is turned off` });
    }
    if (path.match(/\/ops\/[a-z_]+$/) && req.method() === "POST" && !path.endsWith("_list")) {
      const body = req.postDataJSON() as Record<string, unknown>;
      calls.push({ method: "POST", path, body });
      // A person's action on a card, or a draft's edit: the card comes back at its next version.
      if (path.endsWith("/ops/inbox_act") || path.endsWith("/ops/inbox_edit_draft")) {
        const c = byId.get(String(body.card_id))!;
        const next: Card = path.endsWith("/ops/inbox_edit_draft")
          ? { ...c, version: c.version + 1, body: { ...c.body!, editable: { ...c.body!.editable!, fields: c.body!.editable!.fields.map((f) => ({ ...f, value: (body.fields as Record<string, string>)[f.name] ?? f.value })) } } }
          : { ...c, version: c.version + 1, state: body.action === "reopen" ? "open" : "resolved" };
        byId.set(c.id, next);
        return opReply(route, path.endsWith("/ops/inbox_act") ? "inbox_act" : "inbox_edit_draft", { card: next });
      }
      // A created note comes back as the server returns it, so the app can open it.
      if (path.endsWith("/ops/notes_create")) {
        const now = new Date().toISOString();
        return opReply(route, "notes_create", { note: { id: "n_new", ref: "notes:note:n_new", title: String(body.title), body: String(body.body), version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, deletedAt: null } });
      }
      // A created task comes back too, so the palette can open it.
      if (path.endsWith("/ops/tasks_create")) {
        const now = new Date().toISOString();
        const id = `t_new${createdTasks.length || ""}`;
        createdTasks.push({ id, ref: `tasks:task:${id}`, title: String(body.title), notes: null, dueAt: (body.due_at as string) ?? null, dueAllDay: !!body.due_all_day, status: "open", assignee: "person", priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null, plannedAt: (body.planned_at as string) ?? null, estimateMinutes: (body.estimate_minutes as number) ?? null, actualMinutes: null, recurrence: null, waitingOn: null, blockedBy: [], blocked: false, version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null });
        return opReply(route, "tasks_create", { task: createdTasks.at(-1)! });
      }
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith("/chat/sessions") && req.method() === "POST") {
      const body = (req.postDataJSON() ?? {}) as { title?: string };
      calls.push({ method: "POST", path, body });
      const created = { id: `s${nextSessionNum++}`, title: body.title ?? null, lastActivityAt: new Date().toISOString(), preview: null };
      chatSessions.unshift(created);
      return route.fulfill({ json: { session: created } });
    }
    const sm = path.match(/\/chat\/sessions\/([^/]+)$/);
    if (sm && req.method() === "PATCH") {
      const body = (req.postDataJSON() ?? {}) as { title: string };
      calls.push({ method: "PATCH", path, body });
      const found = chatSessions.find((s) => s.id === sm[1]);
      if (found) found.title = body.title;
      return route.fulfill({ json: { ok: true } });
    }
    if (sm && req.method() === "DELETE") {
      calls.push({ method: "DELETE", path, body: {} });
      const idx = chatSessions.findIndex((s) => s.id === sm[1]);
      if (idx !== -1) chatSessions.splice(idx, 1);
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith("/turns") && req.method() === "POST") { calls.push({ method: "POST", path, body: req.postDataJSON() }); return route.fulfill({ json: { ok: true } }); }
    if (path.endsWith("/queue") && req.method() === "POST") { calls.push({ method: "POST", path, body: req.postDataJSON() }); return route.fulfill({ json: { ok: true } }); }
    if (path.endsWith("/interrupt") && req.method() === "POST") { calls.push({ method: "POST", path, body: {} }); return route.fulfill({ json: { ok: true } }); }
    if (path.endsWith("/chat/sessions")) return route.fulfill({ json: { items: [...chatSessions] } });
    if (path.endsWith("/history")) return route.fulfill({ json: { items: [] } });
    if (path.endsWith("/modules")) return route.fulfill({ json: { modules: MANIFESTS.map((m) => ({ id: m.id, title: m.title, summary: m.summary, core: !!m.core, enabled: !opts.off?.includes(m.id), dependsOn: m.dependsOn, wakeOn: m.wakeOn ?? [], wake: false })) } });
    if (path.endsWith("/ops/tasks_list")) {
      // The date windows filter as the server does (Today and Calendar read by window).
      const w = (req.postDataJSON() ?? {}) as { due_after?: string; due_before?: string; reminder_after?: string; reminder_before?: string; planned_after?: string; planned_before?: string; unplanned?: boolean };
      const ms = (s?: string | null) => (s ? Date.parse(s) : NaN);
      const tasks = [...(opts.tasks ?? []), ...createdTasks].filter((t) =>
        (!w.due_after || ms(t.dueAt) >= ms(w.due_after)) && (!w.due_before || ms(t.dueAt) <= ms(w.due_before))
        && (!w.reminder_after || ms(t.reminderAt) >= ms(w.reminder_after)) && (!w.reminder_before || ms(t.reminderAt) < ms(w.reminder_before))
        && (!w.planned_after || ms(t.plannedAt) >= ms(w.planned_after)) && (!w.planned_before || ms(t.plannedAt) < ms(w.planned_before))
        && (!w.unplanned || (!t.plannedAt && t.status === "open")));
      return opReply(route, "tasks_list", { tasks });
    }
    if (path.endsWith("/ops/views_list")) {
      const pinned = (req.postDataJSON() as { pinned?: boolean } | null)?.pinned;
      return opReply(route, "views_list", { views: (opts.views ?? []).filter((v) => pinned === undefined || v.pinned === pinned) });
    }
    // The operations a person can run, and whether each only reads (generated UI's Query and Mutation).
    if (path.endsWith("/ops") && req.method() === "GET") {
      const read = ["tasks_list", "notes_list", "views_list", "views_get", "calendar_list_events", "workspace_search", "crm_list", "crm_timeline", "crm_pipeline"];
      const write = ["tasks_create", "tasks_update", "tasks_delete", "notes_create", "views_create", "views_update", "views_pin", "views_delete"];
      return route.fulfill({ json: { operations: [...read.map((name) => ({ name, module: name.split("_")[0], effect: "read" })), ...write.map((name) => ({ name, module: name.split("_")[0], effect: "write" }))] } });
    }
    if (path.endsWith("/ops/notes_list")) return opReply(route, "notes_list", { notes: [] });
    if (path.endsWith("/inbox")) {
      const view = url.searchParams.get("view") ?? "all";
      const kindParam = url.searchParams.get("kind");
      const kinds = kindParam ? new Set(kindParam.split(",").map((s) => s.trim()).filter(Boolean)) : null;
      const offset = Number(url.searchParams.get("cursor") ?? 0) || 0;
      const pageSize = opts.pageSize ?? 50;
      const filtered = [...byId.values()].filter((c) => {
        if (view === "needs_me" && !((c.state === "open" || c.state === "executing") && ["approval", "draft", "commitment", "followup", "alert"].includes(c.kind))) return false;
        if (view === "ready" && !(c.state === "open" && ["briefing", "report"].includes(c.kind))) return false;
        if (view === "archive" && !(c.state === "resolved" || c.state === "archived")) return false;
        if (view === "all" && !(c.state === "open" || c.state === "snoozed" || c.state === "executing")) return false;
        if (kinds && !kinds.has(c.kind)) return false;
        return true;
      });
      const slice = filtered.slice(offset, offset + pageSize);
      const nextCursor = offset + pageSize < filtered.length ? String(offset + pageSize) : null;
      return route.fulfill({ json: { cards: slice, nextCursor } });
    }
    return route.fulfill({ json: {} });
  });
  return calls;
}

/** Push one SSE event onto the page's live EventSource stream. */
export async function pushStream(page: Page, type: string, data: Record<string, unknown>) {
  await page.evaluate(([t, d]) => {
    const payload = JSON.stringify({ type: t, workspaceId: "ws1", data: d });
    for (const es of ((window as unknown as { __dlStreams?: EventSource[] }).__dlStreams ?? [])) {
      if (es.readyState !== EventSource.CLOSED) es.dispatchEvent(new MessageEvent(t, { data: payload }));
    }
  }, [type, data] as const);
}

/** Drag a list row sideways with the pointer, the way a finger swipes it. */
export async function swipe(page: Page, row: Locator, dir: "right" | "left") {
  await row.scrollIntoViewIfNeeded();
  const b = (await row.boundingBox())!;
  const y = b.y + b.height / 2;
  const x0 = dir === "right" ? b.x + 24 : b.x + b.width - 24;
  await page.mouse.move(x0, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(x0 + (dir === "right" ? 1 : -1) * i * 36, y, { steps: 2 }); await page.waitForTimeout(16); }
  await page.mouse.up();
}
