import { describe, it, expect, afterAll } from "vitest";
import { createServer, type ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TalonAdapter, discoverTalon, stripContext } from "../src/runtime/adapters/talon/adapter.js";
import { nextWake } from "../src/http/routes/runtime.js";
import type { RuntimeEvent } from "@dayline/contracts";

/** Minimal fake of Talon's native bridge v1, shaped after protocol.ts and fixtures. */
const calls: { method: string; path: string; body: unknown }[] = [];
let sse: ServerResponse | null = null;
const srv = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url!, "http://x");
    let parsed: unknown; try { parsed = body ? JSON.parse(body) : undefined; } catch { parsed = body; }
    calls.push({ method: req.method!, path: url.pathname + url.search, body: parsed });
    const json = (s: number, j: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (url.pathname === "/health") return json(200, { app: "talon-bridge", ok: true, protocol: 1 });
    if (url.pathname === "/events") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write("retry: 3000\n\n"); sse = res; res.write(`data: ${JSON.stringify({ kind: "hello", chats: [] })}\n\n`); return; }
    if (url.pathname === "/chats" && req.method === "GET") return json(200, { chats: [{ id: "d_1", title: "Plan", lastActive: 1_795_800_000_000, preview: "```dayline_context\n{}\n```\n\nhello" }] });
    if (url.pathname === "/chats" && req.method === "POST") return json(200, { chat: { id: "d_2", title: (JSON.parse(body) as { title: string }).title } });
    if (url.pathname === "/history") return json(200, { chatId: "d_1", messages: [{ id: 5, chatId: "d_1", role: "user", text: "```dayline_context\n{\"v\":1}\n```\n\nPrep me", ts: 1_795_800_000_000 }, { id: 6, chatId: "d_1", role: "assistant", text: "Here", ts: 1_795_800_001_000, tools: [{ id: "t1", name: "Read" }] }] });
    if (url.pathname === "/send") return json(202, { ok: true });
    // Parity routes (talon src/frontend/native/bridge/routes/models.ts, chats.ts).
    if (url.pathname === "/models") return json(200, { active: "deepseek-flash", models: [{ id: "deepseek-flash", displayName: "DeepSeek Flash", provider: "litellm", reasoning: true }] });
    if (url.pathname === "/effort" && req.method === "GET") return json(200, { active: "medium", levels: ["low", "medium", "high"] });
    if (url.pathname === "/commands") return json(200, { commands: [{ name: "status", description: "Show status" }, { name: "backup", description: "Back up", args: "[list|now]", admin: true }] });
    if (url.pathname === "/search") return json(200, { results: [{ chatId: "d_1", chatTitle: "Plan", message: { id: 9, chatId: "d_1", role: "assistant", text: "The Northwind timeline", ts: 1_795_800_002_000 } }] });
    if (url.pathname === "/upload") return json(200, { ok: true, path: "/home/talon/uploads/a.txt", name: url.searchParams.get("filename"), size: 5, mimeType: "text/plain", url: "/media?id=m1", image: false });
    if (url.pathname === "/media") { res.writeHead(200, { "content-type": "text/plain" }); return res.end(`media:${url.searchParams.get("id")}`); }
    // Agent screen routes (talon routes/daemon.ts, routes/memory.ts; shapes from protocol.ts).
    if (url.pathname === "/skills") return json(200, { skills: [{ name: "invoice-chaser", description: "Chase unpaid invoices", enabled: true }] });
    if (url.pathname === "/skills/toggle") return json(200, (parsed as { name: string }).name === "locked" ? { ok: false, error: "Skill \"locked\" is managed by a plugin" } : { ok: true });
    if (url.pathname === "/memory/why") return json(200, { row: { id: 7, kind: "fact", subject: "owner", text: "Prefers mornings", trust: "operator", confidence: 0.9, pinned: false, hitCount: 3, salience: 1, createdAt: 1_795_800_000_000, lastSeenAt: 1_795_900_000_000 }, history: [{ op: "assert", at: 1_795_800_000_000 }] });
    if (url.pathname === "/memory") return url.searchParams.get("kind") === "nope" ? json(400, { ok: false, error: "Unknown kind \"nope\" (fact, directive, …)" }) : json(200, { rows: [{ id: 7, kind: "fact", subject: "owner", text: "Prefers mornings", trust: "operator", confidence: 0.9, pinned: true, hitCount: 3, salience: 1, createdAt: 1_795_800_000_000, lastSeenAt: 1_795_900_000_000 }] });
    if (url.pathname === "/config" && req.method === "POST") return json(200, { heartbeat: true, heartbeatIntervalMinutes: 60, health: { uptimeMs: 5000 } }); // Talon ignored an out-of-range value
    if (url.pathname === "/config") return json(200, { heartbeat: false, heartbeatIntervalMinutes: 30, health: { uptimeMs: 4000 } });
    if (url.pathname === "/logs") return req.headers.authorization === "Bearer client-only" ? json(403, { error: "This credential lacks the operator scope GET /logs requires" }) : json(200, { entries: LOG });
    return json(200, { ok: true });
  });
});
/** Real lines from the test Talon's talon.log (paths shortened), oldest first, as GET /logs returns them. */
const LOG = [
  { ts: 1_795_837_922_757, level: "info", component: "heartbeat", msg: "Triggering heartbeat #21 (last run: 2026-11-27T16:36:22.010Z)" },
  { ts: 1_795_838_040_656, level: "error", component: "heartbeat", msg: "Heartbeat #21 failed (auto)", err: "fetch failed", stack: "OpenAIAgentsOneShotError: fetch failed\n    at runOneShotAgent" },
  { ts: 1_795_996_560_110, level: "info", component: "dream", msg: "Triggering memory consolidation (last run: 2026-11-29T05:57:06.659Z) turn=t-0jfqv2c" },
  { ts: 1_795_996_661_372, level: "info", component: "dream", msg: "Memory consolidation complete (auto), log: C:\\talon\\workspace\\logs\\dreams\\dream-2026-11-29T23-56-00.md" },
  { ts: 1_796_005_497_715, level: "info", component: "cron", msg: "Executing \"dayline-sweep\" [cron_384591a9] (query) in chat d_1795838136487_rxasva" },
  { ts: 1_796_005_518_583, level: "info", component: "cron", msg: "Executed \"dayline-sweep\" [cron_384591a9] in chat d_1795838136487_rxasva" },
  { ts: 1_796_006_000_000, level: "info", component: "heartbeat", msg: "Triggering heartbeat #22 (last run: 2026-11-28T03:55:22.757Z)" },
];
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
afterAll(() => { sse?.end(); srv.close(); });

describe("TalonAdapter", () => {
  const a = new TalonAdapter({ baseUrl: base, token: null });

  it("lists chats and strips the context fence from previews and user history", async () => {
    const s = await a.listSessions({});
    expect(s.items[0]).toMatchObject({ id: "d_1", title: "Plan", preview: "hello" });
    const h = await a.getHistory("d_1", { limit: 50 });
    expect(h.items[0]!.text).toBe("Prep me");
    expect(h.items[1]!.tools?.[0]?.name).toBe("Read");
    expect(calls.find((c) => c.path.startsWith("/history"))!.path).toContain("chatId=d_1");
  });

  it("always titles new chats and prefixes context on send", async () => {
    await a.createSession({});
    expect(calls.find((c) => c.path === "/chats" && c.method === "POST")!.body).toEqual({ title: "New chat" });
    await a.sendTurn({ runtimeSessionId: "d_1", text: "Hi", context: '{"v":1}', origin: "user", submissionId: "s1" });
    const sent = calls.find((c) => c.path === "/send")!.body as { text: string };
    expect(sent.text.startsWith("```dayline_context\n")).toBe(true);
    expect(stripContext(sent.text)).toBe("Hi");
  });

  it("offers the public parity routes: model, effort, commands, search, upload and media (report §3.3)", async () => {
    calls.length = 0;
    expect(await a.models.list("d_1")).toEqual({ active: "deepseek-flash", models: [{ id: "deepseek-flash", name: "DeepSeek Flash", provider: "litellm", reasoning: true }] });
    await a.models.set("d_1", "deepseek-flash"); await a.models.setEffort("d_1", "high");
    expect(calls.filter((c) => c.method === "POST").map((c) => [c.path, c.body])).toEqual([["/model", { chatId: "d_1", model: "deepseek-flash" }], ["/effort", { chatId: "d_1", effort: "high" }]]);
    expect((await a.models.effort("d_1")).levels).toEqual(["low", "medium", "high"]);
    expect((await a.listCommands()).map((c) => c.name)).toEqual(["status", "backup"]);
    expect(await a.searchMessages("northwind")).toEqual([expect.objectContaining({ sessionId: "d_1", sessionTitle: "Plan", text: "The Northwind timeline" })]);
    // An upload's ref is the daemon path the model reads; a history attachment's ref is Talon's media path.
    expect((await a.upload(new TextEncoder().encode("hello"), { name: "a.txt", mime: "text/plain" })).ref).toBe("/home/talon/uploads/a.txt");
    expect(await (await a.fetchMedia("/media?id=m1")).text()).toBe("media:m1");
    expect(await (await a.fetchMedia("m2")).text()).toBe("media:m2");
    await a.sendTurn({ runtimeSessionId: "d_1", text: "", attachments: [{ ref: "/home/talon/uploads/a.txt", name: "a.txt", mime: "text/plain" }], origin: "user", submissionId: "s2" });
    expect(calls.filter((c) => c.path === "/send").at(-1)!.body).toEqual({ chatId: "d_1", text: "", attachments: [{ path: "/home/talon/uploads/a.txt" }] });
  });

  it("hides an approval block from the person, as it does the context block", () => {
    expect(stripContext("```dayline_approval\n{\"card_id\":\"crd_1\",\"approval_nonce\":\"ab\"}\n```\nSend the quote to Priya")).toBe("Send the quote to Priya");
    expect(stripContext("```dayline_context\n{}\n```\n\nHi")).toBe("Hi");
  });

  it("queues a follow-up and clears the queue before interrupting", async () => {
    calls.length = 0;
    await a.queue("d_1", "Check Friday too");
    expect(calls).toEqual([{ method: "POST", path: "/queue", body: { chatId: "d_1", text: "Check Friday too" } }]);
    calls.length = 0;
    await a.interrupt("d_1");
    expect(calls.map((c) => c.path)).toEqual(["/queue", "/chats/interrupt"]);
    expect(calls[0]!.body).toEqual({ chatId: "d_1", text: "" });
  });

  it("normalises bridge events", async () => {
    const got: RuntimeEvent[] = [];
    a.subscribe((e) => got.push(e));
    await a.connect();
    await new Promise((r) => setTimeout(r, 100));
    for (const ev of [{ kind: "turn_start", chatId: "d_1" }, { kind: "reasoning", chatId: "d_1", text: "Thinking step" }, { kind: "delta", chatId: "d_1", text: "He" }, { kind: "tool", chatId: "d_1", id: "t9", name: "inbox_publish", phase: "call" }, { kind: "turn_end", chatId: "d_1", delivered: true }])
      sse!.write(`data: ${JSON.stringify(ev)}\n\n`);
    await new Promise((r) => setTimeout(r, 150));
    expect(got.map((e) => e.t)).toEqual(expect.arrayContaining(["connection", "replay.gap", "turn.started", "turn.reasoning", "turn.delta", "turn.tool", "turn.ended"]));
    expect(got.find((e) => e.t === "turn.reasoning")).toMatchObject({ text: "Thinking step" });
    expect(got.find((e) => e.t === "turn.tool")).toMatchObject({ name: "inbox_publish", phase: "start" });
    // A model error ends the turn with its message, and Talon's turn_end after it isn't reported as ok.
    got.length = 0;
    for (const ev of [{ kind: "turn_start", chatId: "d_2" }, { kind: "error", chatId: "d_2", message: "401 Incorrect API key provided" }, { kind: "error", chatId: "d_2", message: "401 Incorrect API key provided" }, { kind: "turn_end", chatId: "d_2" }])
      sse!.write(`data: ${JSON.stringify(ev)}\n\n`);
    await new Promise((r) => setTimeout(r, 150));
    expect(got.filter((e) => e.t === "turn.ended")).toEqual([{ t: "turn.ended", session: "d_2", turn: null, status: "error", error: "401 Incorrect API key provided" }]);
    await a.close();
  });

  it("reads skills, memory, the heartbeat and the log for the Agent screen, and says what Talon refused", async () => {
    const b = new TalonAdapter({ baseUrl: base, token: null });
    expect(await b.skills.list()).toEqual([{ id: "invoice-chaser", name: "invoice-chaser", description: "Chase unpaid invoices", enabled: true }]);
    await b.skills.toggle("invoice-chaser", false);
    await expect(b.skills.toggle("locked", false)).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringContaining("managed by a plugin") });
    expect((await b.memory.list({ q: "mornings" }))[0]).toMatchObject({ id: "7", pinned: true, hits: 3, createdAt: "2026-11-27T17:20:00.000Z" });
    await expect(b.memory.list({ kind: "nope" })).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await b.memory.why("7")).history[0]).toMatchObject({ op: "assert" });
    // The reply, not the request, is what Talon now runs.
    expect(await b.heartbeat.set({ intervalMinutes: 2 })).toMatchObject({ enabled: true, intervalMinutes: 60 });
    const runs = b.activity.runs(await b.activity.list({}));
    expect(runs.map((r) => [r.label, r.status])).toEqual([["Heartbeat #22", "running"], ["dayline-sweep", "ok"], ["Memory consolidation", "ok"], ["Heartbeat #21", "failed"]]);
    expect(runs[3]!.error).toBe("OpenAIAgentsOneShotError: fetch failed");
    expect(runs[2]!.transcript).toBe("dreams/dream-2026-11-29T23-56-00.md");
    // Talon restarted after heartbeat #22 began and the log has no end for it: it was cut off, not still running.
    expect(b.activity.runs(await b.activity.list({}), { since: "2026-12-01T00:00:00.000Z" })[0]).toMatchObject({ status: "failed", error: "Cut off when Talon restarted" });
    // A device credential without `operator`: its log read is a scope miss, not "pair again".
    const c = new TalonAdapter({ baseUrl: base, token: "client-only" });
    await expect(c.activity.list({})).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("works out the heartbeat's next wake from the log", () => {
    const at = (iso: string, text: string) => ({ id: iso, at: iso, level: "info" as const, source: "heartbeat", text });
    expect(nextWake(false, 60, [])).toEqual({ at: null, reason: "off" });
    expect(nextWake(true, 60, [at("2026-11-30T10:00:00.000Z", "Triggering heartbeat #3 (last run: never)")])).toEqual({ at: null, reason: "running" });
    // Talon counts from the end of a run, not its start.
    expect(nextWake(true, 60, [at("2026-11-30T10:00:00.000Z", "Triggering heartbeat #3 (last run: never)"), at("2026-11-30T10:08:30.000Z", "Heartbeat #3 complete (auto), log: x.md")])).toEqual({ at: "2026-11-30T11:08:30.000Z", reason: "due" });
    expect(nextWake(true, 60, [at("2026-11-30T10:00:00.000Z", "Cadence restored from state — next heartbeat due 2026-11-30T10:20:00.000Z")])).toEqual({ at: "2026-11-30T10:20:00.000Z", reason: "due" });
    expect(nextWake(true, 60, [])).toEqual({ at: null, reason: "unknown" });
  });
});

describe("discoverTalon", () => {
  it("pins the bridge certificate on Talon's volume, so trusting it never depends on when Dayline started", async () => {
    const home = mkdtempSync(join(tmpdir(), "talon-home-"));
    mkdirSync(join(home, "keys"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-keyout", join(home, "keys", "bridge-key.pem"), "-out", join(home, "keys", "bridge-cert.pem")], { stdio: "ignore" });
    writeFileSync(join(home, "native-bridge.json"), JSON.stringify({ host: "0.0.0.0", port: 19880, scheme: "https", token: "t" }));
    const der = execFileSync("openssl", ["x509", "-in", join(home, "keys", "bridge-cert.pem"), "-outform", "DER"]);
    expect(await discoverTalon(home)).toMatchObject({ baseUrl: "https://127.0.0.1:19880", token: "t", fingerprint: createHash("sha256").update(der).digest("hex") });
    writeFileSync(join(home, "native-bridge.json"), JSON.stringify({ host: "127.0.0.1", port: 19880, scheme: "http", token: null }));
    expect((await discoverTalon(home))?.fingerprint).toBeUndefined();
  });
});
