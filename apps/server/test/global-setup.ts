import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEmbedded } from "../src/db/embedded.js";

export default async function setup({ provide }: { provide: (k: string, v: string) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "dayline-test-"));
  const pg = await startEmbedded(dir, { persistent: false });
  provide("dbUrl", pg.url);
  return async () => { await pg.stop(); rmSync(dir, { recursive: true, force: true }); };
}
