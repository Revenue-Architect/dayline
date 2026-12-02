/**
 * Reset the owner's password when they can't sign in (no email needed). Prints a new random password,
 * signs out every session, and leaves the rest untouched. In compose:
 *   docker compose exec dayline node --import tsx src/cli/reset-password.ts
 * Locally (embedded Postgres, the server running): pnpm --filter @dayline/server reset-password
 */
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { hashPassword } from "better-auth/crypto";
import { createPool, type Db } from "../db/pool.js";

/** Sets `password` on the owner's credential and ends their sessions; returns the owner's email. */
export async function resetOwnerPassword(db: Db, password: string): Promise<string> {
  const owner = (await db.query<{ id: string; email: string }>("select id, email from users order by created_at limit 1")).rows[0];
  if (!owner) throw new Error("This install has no owner yet: open Dayline in a browser to set it up.");
  const r = await db.query(`update auth_account set password=$1, "updatedAt"=now() where "providerId"='credential' and "userId"=$2`, [await hashPassword(password), owner.id]);
  if (r.rowCount !== 1) throw new Error("The owner has no password sign-in to reset.");
  await db.query(`delete from auth_session where "userId"=$1`, [owner.id]);
  return owner.email;
}

async function main() {
  const port = process.env.DAYLINE_PG_PORT ?? "54329";
  const db = createPool(process.env.DATABASE_URL || `postgres://dayline:dayline@127.0.0.1:${port}/dayline`);
  try {
    const pw = randomBytes(12).toString("base64url");
    const email = await resetOwnerPassword(db, pw);
    console.log(`Password reset for ${email}. Every session is signed out.\nNew password: ${pw}\nSign in with it, then change it in Settings.`);
  } finally { await db.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
