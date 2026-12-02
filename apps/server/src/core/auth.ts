import { betterAuth, type User } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { randomInt, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/pool.js";
import type { Config } from "../config.js";
import { newId } from "./ids.js";
import { log } from "./log.js";

/**
 * Better Auth on Dayline's own `users` table (spec §2). Its session/account/verification
 * tables are named auth_* and created by Better Auth's own migration on start.
 * v0.1 is single-owner (FR-AC-1): sign-up is only allowed while no user exists.
 */
export function createAuth(db: Db, cfg: Config, setup: OwnerSetup = { code: null }) {
  // One sign-up at a time in this process: the count check and the insert are not atomic, so two parallel
  // sign-ups could both pass (Fable review). A claim older than 30 s is a failed insert and is let go.
  let claimedAt = 0;
  const options = {
    database: db,
    secret: cfg.BETTER_AUTH_SECRET,
    baseURL: cfg.DAYLINE_PUBLIC_URL,
    basePath: "/api/auth",
    emailAndPassword: { enabled: true, minPasswordLength: 10, autoSignIn: true },
    user: {
      modelName: "users",
      fields: { emailVerified: "email_verified", createdAt: "created_at", updatedAt: "updated_at" },
      additionalFields: { timezone: { type: "string" as const, required: false } },
    },
    session: { modelName: "auth_session", expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    account: { modelName: "auth_account" },
    verification: { modelName: "auth_verification" },
    advanced: {
      database: { generateId: ({ model }: { model: string }) => (model === "user" || model === "users" ? newId("usr") : newId("ses")) },
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" as const },
    },
    // A sign-up over HTTP needs the setup code the server logged on a fresh install, so whoever reaches the
    // address first can't claim it. The server's own call (bootstrapOwner) has no request and needs none.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-up/email" || !ctx.request) return;
        if (!setupCodeMatches(setup.code, ctx.request.headers.get(SETUP_CODE_HEADER))) {
          throw new APIError("FORBIDDEN", { code: "SETUP_CODE", message: "That setup code doesn't match." });
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user: User & Record<string, unknown>) => {
            if (Date.now() - claimedAt < 30_000) return false;
            claimedAt = Date.now();
            const r = await db.query<{ n: string }>("select count(*)::text as n from users");
            if (Number(r.rows[0]?.n ?? 0) > 0) { claimedAt = 0; return false; } // single owner in v0.1
            // The browser's timezone, kept only if it is a real one.
            return { data: { ...user, timezone: validTimezone((user as { timezone?: unknown }).timezone) } };
          },
          after: async (u: User & Record<string, unknown>) => {
            claimedAt = 0;
            // The user is already committed: a failed write is logged, and bootstrapOwner repairs the membership on the next start.
            if (setup.workspaceId) {
              await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner') on conflict do nothing", [setup.workspaceId, u.id])
                .catch((e) => log.error("owner membership not saved; restart Dayline to repair it", { err: String(e) }));
              // A browser setup sets the workspace's timezone from the owner's browser (the env default is UTC).
              const tz = validTimezone((u as { timezone?: unknown }).timezone);
              if (tz) await db.query("update workspaces set timezone=$1 where id=$2", [tz, setup.workspaceId]).catch((e) => log.warn("workspace timezone not saved", { err: String(e) }));
              setup.onOwner?.();
            }
          },
        },
      },
    },
    trustedOrigins: trustedOrigins(cfg.DAYLINE_PUBLIC_URL),
  };
  const auth = betterAuth(options);
  return { auth, options };
}

export type Auth = ReturnType<typeof createAuth>["auth"];

/** A fresh install's setup code (it only works while no user exists) and the workspace the owner joins. */
export interface OwnerSetup { code: string | null; workspaceId?: string; /** Set by main: the owner was just created in the browser. */ onOwner?: () => void }

export const SETUP_CODE_HEADER = "x-dayline-setup-code";
// No 0/O or 1/I/L: the code is read off a log and typed. 12 characters of 31 is about 59 bits.
const SETUP_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * The setup code for an install with no owner: made on first need and printed as a plain line whatever the
 * log level, so `docker compose logs dayline | grep "setup code"` finds it. Returns whether setup is needed.
 */
export async function ensureSetupCode(db: Db, setup: OwnerSetup, publicUrl: string) {
  if ((await db.query("select 1 from users limit 1")).rowCount) { setup.code = null; return false; }
  if (!setup.code) {
    setup.code = newSetupCode();
    process.stdout.write(`Dayline setup code: ${setup.code} (open ${publicUrl} to create the owner)\n`);
  }
  return true;
}

function newSetupCode() {
  const c = Array.from({ length: 12 }, () => SETUP_ALPHABET[randomInt(SETUP_ALPHABET.length)]).join("");
  return `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`;
}

/** Where sign-in works: the public address, plus the Vite dev server's origins outside production. */
export function trustedOrigins(publicUrl: string) {
  return [new URL(publicUrl).origin, ...(process.env.NODE_ENV === "production" ? [] : ["http://127.0.0.1:5173", "http://localhost:5173"])];
}

function validTimezone(tz: unknown): string | null {
  if (typeof tz !== "string" || !tz) return null;
  try { return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone; } catch { return null; }
}

/** Spaces, dashes and case don't matter, as typed from a log. */
function setupCodeMatches(expected: string | null, given: string | null) {
  if (!expected || !given) return false;
  const norm = (s: string) => Buffer.from(s.toUpperCase().replace(/[^A-Z0-9]/g, ""));
  const a = norm(expected), b = norm(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function migrateAuth(options: Parameters<typeof getMigrations>[0]) {
  const m = await getMigrations(options);
  if (m.toBeCreated.length || m.toBeAdded.length) {
    await m.runMigrations();
    log.info("auth tables migrated", { created: m.toBeCreated.map((t) => t.table), added: m.toBeAdded.map((t) => t.table) });
  }
}

/** Create the owner from DAYLINE_OWNER_EMAIL/PASSWORD on first start and make them workspace owner. */
export async function bootstrapOwner(db: Db, auth: Auth, cfg: Config, workspaceId: string) {
  const n = await db.query<{ id: string }>("select id from users order by created_at limit 1");
  let ownerId = n.rows[0]?.id;
  if (!ownerId && cfg.DAYLINE_OWNER_EMAIL && cfg.DAYLINE_OWNER_PASSWORD) {
    await auth.api.signUpEmail({ body: { email: cfg.DAYLINE_OWNER_EMAIL, password: cfg.DAYLINE_OWNER_PASSWORD, name: "Owner", timezone: cfg.DAYLINE_TIMEZONE } });
    ownerId = (await db.query<{ id: string }>("select id from users order by created_at limit 1")).rows[0]?.id;
    log.info("owner account created", { email: cfg.DAYLINE_OWNER_EMAIL });
  }
  if (ownerId) {
    await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner') on conflict do nothing", [workspaceId, ownerId]);
  }
  return ownerId ?? null;
}

/** The signed-in person as the web app shows them. */
export async function userProfile(db: Db, userId: string) {
  return (await db.query("select id, email, name, timezone from users where id=$1", [userId])).rows[0];
}
