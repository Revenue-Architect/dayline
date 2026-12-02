import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Db } from "./pool.js";
import { log } from "../core/log.js";

const defaultMigrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const SNAPSHOT_RE = /^dayline-.+-before-.+\.dump$/;
const KEEP_SNAPSHOTS = 5;

export interface MigrateOptions {
  databaseUrl?: string;
  backupDir?: string;
  migrationsDir?: string;
  now?: () => Date;
}

function snapshotFilename(at: Date, firstPendingFile: string): string {
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  const stem = firstPendingFile.replace(/\.sql$/, "");
  return `dayline-${stamp}-before-${stem}.dump`;
}

function redactDatabaseUrl(text: string, databaseUrl: string): string {
  let out = text.split(databaseUrl).join("[REDACTED]");
  try {
    const parsed = new URL(databaseUrl);
    if (parsed.password) {
      out = out.split(parsed.password).join("[REDACTED]");
      out = out.split(decodeURIComponent(parsed.password)).join("[REDACTED]");
    }
  } catch { /* connection string may not be URL-shaped */ }
  return out.replace(/postgres(?:ql)?:\/\/\S+/gi, "[REDACTED]");
}

function runPgDump(databaseUrl: string, outFile: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // The password goes in the environment, not the argument list, which any process list shows (Fable review, nit).
    const u = new URL(databaseUrl);
    const password = decodeURIComponent(u.password);
    u.password = "";
    execFile(
      "pg_dump",
      ["--format=custom", `--file=${outFile}`, `--dbname=${u.toString()}`],
      { env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) } },
      (err, _stdout, stderr) => {
        if (!err) { resolve(); return; }
        // Never use err.message or err.cmd: Node embeds the full argv (including --dbname) there.
        const raw = (stderr ?? "").trim() || (err as NodeJS.ErrnoException).code || "non-zero exit";
        const detail = redactDatabaseUrl(String(raw), databaseUrl);
        reject(new Error(`pre-migration pg_dump failed: ${detail}`));
      },
    );
  });
}

/** Plain ordered SQL migrations (ADR-017 amendment). One transaction per file, guarded by an advisory lock. */
export async function migrate(db: Db, opts: MigrateOptions = {}): Promise<string[]> {
  const migrationsDir = opts.migrationsDir ?? defaultMigrationsDir;
  const backupDir = opts.backupDir?.trim() || undefined;
  const client = await db.connect();
  const applied: string[] = [];
  try {
    await client.query("select pg_advisory_lock(727001)");
    await client.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    const done = new Set((await client.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name));
    const files = (await readdir(migrationsDir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    const pending = files.filter((f) => !done.has(f));

    if (pending.length > 0 && backupDir) {
      const databaseUrl = opts.databaseUrl
        ?? (db as unknown as { options?: { connectionString?: string } }).options?.connectionString;
      if (!databaseUrl) throw new Error("pre-migration pg_dump failed: database URL is required when DAYLINE_BACKUP_DIR is set");
      await mkdir(backupDir, { recursive: true });
      const dumpName = snapshotFilename((opts.now ?? (() => new Date()))(), pending[0]!);
      const dumpPath = join(backupDir, dumpName);
      try {
        await runPgDump(databaseUrl, dumpPath);
      } catch (e) {
        await rm(dumpPath, { force: true }).catch(() => {});
        throw e;
      }
      log.info("pre-migration backup created", { file: dumpName });
      const snapshots = (await readdir(backupDir)).filter((name) => SNAPSHOT_RE.test(name)).sort();
      for (const old of snapshots.slice(0, Math.max(0, snapshots.length - KEEP_SNAPSHOTS))) {
        await unlink(join(backupDir, old));
      }
    }

    for (const f of pending) {
      const sql = await readFile(join(migrationsDir, f), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations(name) values ($1)", [f]);
        await client.query("commit");
        applied.push(f);
        log.info("migration applied", { file: f });
      } catch (e) {
        await client.query("rollback");
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.query("select pg_advisory_unlock(727001)").catch(() => {});
    client.release();
  }
  return applied;
}

/** The newest applied migration and how many there are (System Health). */
export async function migrationState(db: Db): Promise<{ latest: string | null; count: number }> {
  const r = await db.query<{ name: string; n: number }>("select max(name) as name, count(*)::int as n from schema_migrations");
  return { latest: r.rows[0]?.name ?? null, count: r.rows[0]?.n ?? 0 };
}
