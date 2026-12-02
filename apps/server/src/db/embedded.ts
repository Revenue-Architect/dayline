import EmbeddedPostgres from "embedded-postgres";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { log } from "../core/log.js";

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
    s.on("error", rej);
  });
}

/**
 * Killing the dev server on Windows takes its Postgres child down without a clean shutdown, leaving
 * postmaster.pid behind; the next start then waits forever. Drop the lock when its process is gone.
 */
function clearStaleLock(dir: string) {
  const lock = join(dir, "postmaster.pid");
  if (!existsSync(lock)) return;
  const pid = Number(readFileSync(lock, "utf8").split("\n")[0]);
  try { process.kill(pid, 0); } catch { rmSync(lock); log.info("removed stale postgres lock", { pid }); }
}

/** Local real Postgres 17 for development and tests (no Docker). */
export async function startEmbedded(dataDir: string, opts: { port?: number; persistent?: boolean } = {}) {
  const dir = resolve(dataDir, "pg");
  const port = opts.port ?? (await freePort());
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: "dayline", password: "dayline", port, persistent: opts.persistent ?? true, onLog: () => {}, onError: (m) => log.debug("pg", { m: String(m) }) });
  if (!existsSync(join(dir, "PG_VERSION"))) await pg.initialise();
  clearStaleLock(dir);
  await pg.start();
  try { await pg.createDatabase("dayline"); } catch { /* exists */ }
  const url = `postgres://dayline:dayline@127.0.0.1:${port}/dayline`;
  log.info("embedded postgres started", { port });
  return { url, stop: () => pg.stop() };
}
