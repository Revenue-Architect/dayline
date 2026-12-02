import { describe, it, expect, afterAll } from "vitest";
import { createServer } from "node:https";
import type { ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { createHash, X509Certificate, randomBytes } from "node:crypto";
import { join } from "node:path";
import { TalonAdapter } from "../src/runtime/adapters/talon/adapter.js";
import { talonFetch, fetchPairPayload } from "../src/runtime/adapters/talon/pinned.js";
import { RuntimeRegistry, deviceIdOf } from "../src/runtime/registry.js";
import { RealtimeHub } from "../src/core/realtime.js";
import { SecretBox } from "../src/core/secrets.js";
import { testDb, freshWorkspace } from "./helpers.js";

/**
 * A fake of Talon's bridge auth over https with its own self-signed certificate, shaped after talon
 * bridge/routes/auth.ts, credentials/upgrade.ts and links/companion-pairing.ts (04a Part 1 §1). The
 * fixture certificate is a test-only key pair.
 */
const cert = readFileSync(join(import.meta.dirname, "fixtures", "bridge-cert.pem"), "utf8");
const key = readFileSync(join(import.meta.dirname, "fixtures", "bridge-key.pem"), "utf8");
const FP = createHash("sha256").update(new X509Certificate(cert).raw).digest("hex");
const SHARED = "shared-bridge-token-0123456789";
const creds = new Map<string, { deviceId: string | null; scopes: string[] }>();
const rotate = new Set<string>();
const grants = new Map<string, { url: string; token: string; fingerprint: string; label: string }>();
let minted = 0;
const mint = (deviceId: string | null, scopes: string[]) => { const t = `tdc1.${String(++minted).padStart(16, "0")}.${"x".repeat(43)}`; creds.set(t, { deviceId, scopes }); return t; };
const calls: { path: string; auth: string | null; body: unknown }[] = [];
let sse: ServerResponse | null = null;

const srv = createServer({ cert, key }, (req, res) => {
  let raw = ""; req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url!, "https://x");
    const body = raw ? JSON.parse(raw) : undefined;
    const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "") || null;
    calls.push({ path: url.pathname, auth: bearer, body });
    const json = (s: number, j: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (url.pathname === "/pair") {
      const g = grants.get(url.searchParams.get("grant") ?? "");
      if (!g || url.searchParams.get("format") !== "json") return json(404, { ok: false, error: "Unknown, expired, or already-used pairing link" });
      grants.delete(url.searchParams.get("grant")!);
      return json(200, { url: g.url, token: g.token, fingerprint: g.fingerprint, label: g.label });
    }
    const who = bearer === SHARED ? { kind: "shared" as const } : bearer && creds.has(bearer) ? { kind: "device" as const, ...creds.get(bearer)! } : null;
    if (url.pathname === "/health") return json(200, { ok: true, protocol: 1, ...(who ? { backend: "openai-agents", model: "deepseek-flash", botName: "Talon" } : {}) });
    if (!who) return json(401, { ok: false, error: "Unauthorized" });
    if (url.pathname === "/auth/whoami") {
      return json(200, who.kind === "shared" ? { ok: true, kind: "shared", scopes: ["device", "client", "operator"], action: "upgrade" }
        : { ok: true, kind: "device", scopes: who.scopes, deviceId: who.deviceId, ...(rotate.has(bearer!) ? { action: "rotate" } : {}) });
    }
    if (url.pathname === "/auth/upgrade") {
      if (who.kind === "shared") return json(200, { ok: true, token: mint(body.deviceId, ["client", "operator"]), deviceId: body.deviceId });
      if (who.deviceId && who.deviceId !== body.deviceId) return json(403, { ok: false, error: "belongs to another device" });
      return json(200, { ok: true, token: mint(body.deviceId, who.scopes), deviceId: body.deviceId });
    }
    if (url.pathname === "/events") { res.writeHead(200, { "content-type": "text/event-stream" }); sse = res; res.write(`data: ${JSON.stringify({ kind: "hello" })}\n\n`); return; }
    if (url.pathname === "/chats") return json(200, { chats: [] });
    return json(200, { ok: true });
  });
});
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const base = `https://127.0.0.1:${(srv.address() as { port: number }).port}`;
afterAll(() => { sse?.end(); srv.closeAllConnections(); srv.close(); });

const authCalls = () => calls.filter((c) => c.path.startsWith("/auth/"));

describe("Talon connect: pinning, pairing, upgrade and rotation (spec §8.1)", () => {
  it("pins the bridge certificate: the right fingerprint connects, any other is refused", async () => {
    expect((await talonFetch(FP)(base + "/health")).ok).toBe(true);
    await expect(talonFetch("00".repeat(32))(base + "/health")).rejects.toThrow();
  });

  it("collects a pairing link once, as JSON, over the certificate it names", async () => {
    grants.set("g1", { url: base, token: "t", fingerprint: FP.toUpperCase().match(/.{2}/g)!.join(":"), label: "laptop" });
    expect(await fetchPairPayload(`${base}/pair?grant=g1`)).toEqual({ url: base, token: "t", fingerprint: FP, label: "laptop" });
    await expect(fetchPairPayload(`${base}/pair?grant=g1`)).rejects.toThrow(/already used/);
    grants.set("g2", { url: base, token: "t", fingerprint: "ab".repeat(32), label: "laptop" });
    await expect(fetchPairPayload(`${base}/pair?grant=g2`)).rejects.toThrow(/does not match/);
    await expect(fetchPairPayload("https://example.com/settings")).rejects.toThrow(/pairing link/);
  });

  it("trades the shared token for Dayline's own credential, stored before it is used", async () => {
    calls.length = 0;
    const saved: string[] = [];
    const a = new TalonAdapter({ baseUrl: base, token: SHARED, fingerprint: FP, deviceId: "dayline-ws_1", onToken: async (t) => { saved.push(t); expect(calls.some((c) => c.auth === t)).toBe(false); } });
    await a.connect();
    expect(authCalls().map((c) => [c.path, c.auth === SHARED])).toEqual([["/auth/whoami", true], ["/auth/upgrade", true]]);
    expect(authCalls()[1]!.body).toEqual({ deviceId: "dayline-ws_1", client: "companion", scopes: ["client", "operator"] });
    expect(saved).toHaveLength(1);
    await a.listSessions({});
    expect(calls.findLast((c) => c.path === "/chats")!.auth).toBe(saved[0]);
    expect(a.connectionInfo()).toMatchObject({ mode: "paired", credential: "device", deviceId: "dayline-ws_1", fingerprint: FP });
    expect(await a.profile.get()).toEqual({ type: "talon", name: "Talon", backend: "openai-agents", model: "deepseek-flash" });
    await a.close();
  });

  it("rotates its credential when Talon asks", async () => {
    const old = mint("dayline-ws_2", ["client", "operator"]); rotate.add(old);
    calls.length = 0;
    const saved: string[] = [];
    const a = new TalonAdapter({ baseUrl: base, token: old, fingerprint: FP, deviceId: "dayline-ws_2", onToken: async (t) => { saved.push(t); } });
    await a.connect();
    expect(authCalls().map((c) => c.path)).toEqual(["/auth/whoami", "/auth/upgrade"]);
    expect(authCalls()[1]!.body).toEqual({ deviceId: "dayline-ws_2" });
    expect(saved[0]).not.toBe(old);
    await a.close();
  });

  it("starts again from the shared token when its own credential was revoked", async () => {
    calls.length = 0;
    const saved: string[] = [];
    const a = new TalonAdapter({ baseUrl: base, token: "tdc1.revoked.000", sharedToken: SHARED, fingerprint: FP, deviceId: "dayline-ws_3", onToken: async (t) => { saved.push(t); } });
    await a.connect();
    expect(authCalls().map((c) => [c.path, c.auth === SHARED])).toEqual([["/auth/whoami", false], ["/auth/whoami", true], ["/auth/upgrade", true]]);
    expect(saved).toHaveLength(1);
    await a.close();
  });

  it("does not present a refused credential again (the bridge locks an address out after 20 failures)", async () => {
    const a = new TalonAdapter({ baseUrl: base, token: "tdc1.bogus.000", fingerprint: FP, deviceId: "dayline-ws_4" });
    await expect(a.connect()).rejects.toThrow(/pair again/);
    calls.length = 0;
    await expect(a.connect()).rejects.toThrow(/pair again/);
    expect(calls.filter((c) => c.auth === "tdc1.bogus.000")).toEqual([]);
    expect(a.connectionInfo().refused).toBe(true);
    await a.close();
  });

  it("pairs a Talon on another machine: binds the unbound credential, stores only the bound one, encrypted, and resumes it after a restart", async () => {
    const db = await testDb();
    const ws = await freshWorkspace(db);
    const secrets = new SecretBox(randomBytes(32).toString("base64"));
    const unbound = mint(null, ["device", "client", "operator"]);
    const reg = new RuntimeRegistry(db, new RealtimeHub(), secrets);
    const sup = await reg.pairTalon(ws, { url: base, token: unbound, fingerprint: FP, label: "laptop" });
    expect(sup.adapter.connectionInfo?.()).toMatchObject({ mode: "paired", credential: "device", deviceId: deviceIdOf(ws) });
    const row = (await db.query<{ label: string; config: Record<string, unknown>; secret_ref: string }>("select label, config, secret_ref from runtime_connections where workspace_id=$1", [ws])).rows[0]!;
    expect(row).toMatchObject({ label: "Talon (laptop)", config: { mode: "paired", base_url: base, tls_fingerprint: FP } });
    const stored = await secrets.get<{ token: string }>(db, ws, row.secret_ref);
    expect(stored.token).not.toBe(unbound);
    expect(creds.get(stored.token)?.deviceId).toBe(deviceIdOf(ws));
    const ct = (await db.query<{ ciphertext: Buffer }>("select ciphertext from secrets where workspace_id=$1 and id=$2", [ws, row.secret_ref])).rows[0]!.ciphertext;
    expect(ct.toString("utf8")).not.toContain(stored.token);
    await reg.stopAll();

    const after = new RuntimeRegistry(db, new RealtimeHub(), secrets);
    const resumed = await after.start(ws);
    expect(resumed?.health.state).toBe("up");
    expect(resumed?.adapter.connectionInfo?.()).toMatchObject({ mode: "paired", credential: "device" });
    await after.stopAll();
  });

  it("keeps the paired Talon and its credential when the local one it switches to doesn't answer (Fable review, 7)", async () => {
    const db = await testDb();
    const ws = await freshWorkspace(db);
    const secrets = new SecretBox(randomBytes(32).toString("base64"));
    const reg = new RuntimeRegistry(db, new RealtimeHub(), secrets);
    await reg.pairTalon(ws, { url: base, token: mint(null, ["device", "client", "operator"]), fingerprint: FP, label: "laptop" });
    const before = (await db.query<{ secret_ref: string }>("select secret_ref from runtime_connections where workspace_id=$1", [ws])).rows[0]!;
    const pairedToken = (await secrets.get<{ token: string }>(db, ws, before.secret_ref)).token;
    // Nothing listens on this port: the local Talon is down.
    const sup = await reg.ensureTalon(ws, { url: "http://127.0.0.1:9" });
    expect(sup.adapter.connectionInfo?.()).toMatchObject({ mode: "paired", credential: "device" });
    const after = (await db.query<{ secret_ref: string; config: Record<string, unknown> }>("select secret_ref, config from runtime_connections where workspace_id=$1", [ws])).rows[0]!;
    expect(after).toMatchObject({ secret_ref: before.secret_ref, config: { mode: "paired", base_url: base } });
    expect((await secrets.get<{ token: string }>(db, ws, before.secret_ref)).token).toBe(pairedToken);
    await reg.stopAll();
  });

  it("refuses a pairing whose credential Talon won't accept, and stores nothing", async () => {
    const db = await testDb();
    const ws = await freshWorkspace(db);
    const reg = new RuntimeRegistry(db, new RealtimeHub(), new SecretBox(randomBytes(32).toString("base64")));
    await expect(reg.pairTalon(ws, { url: base, token: "tdc1.spent.000", fingerprint: FP })).rejects.toThrow(/pair again/);
    expect((await db.query("select 1 from runtime_connections where workspace_id=$1", [ws])).rowCount).toBe(0);
    expect(reg.get(ws)).toBeNull();
  });
});
