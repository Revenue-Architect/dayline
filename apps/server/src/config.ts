import { z } from "zod";
import { zodMessage } from "./core/errors.js";

const unsetIfEmpty = (v: unknown) => (v === "" ? undefined : v);

const Env = z.object({
  DATABASE_URL: z.string().optional(),
  DAYLINE_EMBEDDED_PG: z.enum(["0", "1"]).default("0"),
  DAYLINE_DATA_DIR: z.string().default(".dayline-data"),
  /** The embedded PostgreSQL's port; change it to run a second local copy beside another (e.g. the smoke test). */
  DAYLINE_PG_PORT: z.coerce.number().int().default(54329),
  DAYLINE_PORT: z.coerce.number().int().default(4400),
  DAYLINE_HOST: z.string().default("127.0.0.1"),
  DAYLINE_PUBLIC_URL: z.string().url().default("http://127.0.0.1:4400"),
  DAYLINE_MASTER_KEY: z.string().min(40, "DAYLINE_MASTER_KEY must be a base64 32-byte key"),
  BETTER_AUTH_SECRET: z.string().min(32),
  /** Optional (an empty value counts as unset): without them the first visit creates the owner with the logged setup code. */
  DAYLINE_OWNER_EMAIL: z.preprocess(unsetIfEmpty, z.string().email().optional()),
  DAYLINE_OWNER_PASSWORD: z.preprocess(unsetIfEmpty, z.string().min(10).optional()),
  DAYLINE_WORKSPACE_NAME: z.string().default("Personal"),
  DAYLINE_TIMEZONE: z.string().default("UTC"),
  DAYLINE_TALON_HOME: z.string().optional(),
  DAYLINE_TALON_URL: z.string().url().optional(),
  /** The built web app (apps/web/dist). When set, the server also serves the app, so one container is the whole product. */
  DAYLINE_WEB_DIST: z.string().optional(),
  /** Directory for pre-migration pg_dump snapshots (spec §10). Unset in local dev and tests. */
  DAYLINE_BACKUP_DIR: z.string().min(1).optional(),
  DAYLINE_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});
export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const msg = zodMessage(parsed.error.issues);
    throw new Error(`Invalid configuration: ${msg}`);
  }
  if (!parsed.data.DATABASE_URL && parsed.data.DAYLINE_EMBEDDED_PG !== "1") {
    throw new Error("Set DATABASE_URL, or DAYLINE_EMBEDDED_PG=1 for a local embedded Postgres");
  }
  return parsed.data;
}
