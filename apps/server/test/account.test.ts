import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import { testDb, TEST_SETUP_CODE } from "./helpers.js";
import { createApp } from "../src/http/app.js";
import { createAuth, migrateAuth, SETUP_CODE_HEADER } from "../src/core/auth.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { RealtimeHub } from "../src/core/realtime.js";
import { loadConfig } from "../src/config.js";
import { createPlatform } from "../src/modules/index.js";
import { resetOwnerPassword } from "../src/cli/reset-password.js";
import type { Db } from "../src/db/pool.js";

/** The owner's password: changed in Settings (Better Auth), or reset from the command line without email. */
let db: Db; let app: ReturnType<typeof createApp>;
const origin = "http://127.0.0.1:4400";
const cfg = loadConfig({ DATABASE_URL: "postgres://unused", DAYLINE_MASTER_KEY: randomBytes(32).toString("base64"), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), DAYLINE_PUBLIC_URL: origin } as NodeJS.ProcessEnv);
const email = "owner@example.test";
const json = { "content-type": "application/json", origin };

const signIn = async (password: string) => {
  const r = await app.request("/api/auth/sign-in/email", { method: "POST", headers: json, body: JSON.stringify({ email, password }) });
  return { status: r.status, cookie: r.headers.get("set-cookie")?.split(";")[0] ?? "" };
};
const signedIn = async (cookie: string) => (await app.request("/api/me", { headers: { cookie } })).status === 200;

beforeAll(async () => {
  db = await testDb();
  const a = createAuth(db, cfg, { code: TEST_SETUP_CODE }); await migrateAuth(a.options);
  const inbox = new InboxService(db);
  app = createApp({ db, auth: a.auth, inbox, hub: new RealtimeHub(), platform: createPlatform(db, inbox), version: "test", publicUrl: origin });
  await db.query("delete from users");
  const r = await app.request("/api/auth/sign-up/email", { method: "POST", headers: { ...json, [SETUP_CODE_HEADER]: TEST_SETUP_CODE }, body: JSON.stringify({ email, password: "first-password-1", name: "Owner" }) });
  expect(r.status).toBe(200);
});


describe("owner password", () => {
  it("changes with the current password and signs out the other sessions", async () => {
    const here = await signIn("first-password-1"); const other = await signIn("first-password-1");
    const change = (currentPassword: string) => app.request("/api/auth/change-password", { method: "POST", headers: { ...json, cookie: here.cookie }, body: JSON.stringify({ currentPassword, newPassword: "second-password-2", revokeOtherSessions: true }) });
    const wrong = await change("not-the-password");
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { code: string }).code).toBe("INVALID_PASSWORD");
    const ok = await change("first-password-1");
    expect(ok.status).toBe(200);
    // Better Auth issues a fresh cookie for this browser; the other browser is signed out.
    expect(await signedIn(ok.headers.get("set-cookie")!.split(";")[0]!)).toBe(true);
    expect(await signedIn(other.cookie)).toBe(false);
    expect((await signIn("first-password-1")).status).toBe(401);
    expect((await signIn("second-password-2")).status).toBe(200);
  });

  it("resets from the command line: the new password works and every session ends", async () => {
    const before = await signIn("second-password-2");
    expect(await resetOwnerPassword(db, "reset-password-3")).toBe(email);
    expect(await signedIn(before.cookie)).toBe(false);
    expect((await signIn("second-password-2")).status).toBe(401);
    expect((await signIn("reset-password-3")).status).toBe(200);
  });

  it("says so when there is no owner yet", async () => {
    await db.query("delete from users");
    await expect(resetOwnerPassword(db, "whatever-pass-4")).rejects.toThrow(/no owner yet/);
  });
});
