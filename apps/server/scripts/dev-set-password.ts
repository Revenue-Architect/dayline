/** Dev only: set a fresh random password for the local owner and write it to the given file (never printed). */
import { writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { createPool } from "../src/db/pool.js";

const out = process.argv[2];
if (!out) throw new Error("usage: dev-set-password.ts <output-file>");
const db = createPool(process.env.DATABASE_URL ?? "postgres://dayline:dayline@127.0.0.1:54329/dayline");
const pw = randomBytes(12).toString("base64url");
const r = await db.query("update auth_account set password=$1 where \"providerId\"='credential' and \"userId\"=(select id from users order by created_at limit 1)", [await hashPassword(pw)]);
if (r.rowCount !== 1) throw new Error("owner credential not found");
writeFileSync(out, pw, { mode: 0o600 });
console.log("password updated; written to", out);
await db.end();
