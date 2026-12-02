import { inject } from "vitest";
import type { Card, OpMap } from "@dayline/contracts";
import { createPool, type Db } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { newId } from "../src/core/ids.js";
import type { OpScope } from "../src/core/operations.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { createPlatform } from "../src/modules/index.js";

declare module "vitest" { export interface ProvidedContext { dbUrl: string } }

let shared: Db | null = null;
/** The setup code the tests give createAuth; a sign-up over HTTP sends it (first-run owner setup). */
export const TEST_SETUP_CODE = "TEST-CODE-2345";

export async function testDb(): Promise<Db> {
  if (!shared) { shared = createPool(inject("dbUrl")); await migrate(shared); }
  return shared;
}

/** A fresh workspace per test keeps tests independent inside one database. */
export async function freshWorkspace(db: Db): Promise<string> {
  const id = newId("ws");
  await db.query("insert into workspaces(id,name,timezone) values ($1,'Test','America/Toronto')", [id]);
  return id;
}

/** Inbox writes through the one operation path (ADR-027), as people and agents make them; `svc` for reads and the sweep. */
export function inboxOps(db: Db, svc = new InboxService(db), platform = createPlatform(db, svc)) {
  const run = <N extends "inbox_publish" | "inbox_update" | "inbox_act" | "inbox_edit_draft">(scope: OpScope, name: N, input: OpMap[N]["input"]) =>
    platform.runner.run<OpMap[N]["output"]>(scope, name, input);
  return {
    svc, platform,
    publish: (scope: OpScope, input: OpMap["inbox_publish"]["input"]) => run(scope, "inbox_publish", input),
    update: (scope: OpScope, input: OpMap["inbox_update"]["input"]) => run(scope, "inbox_update", input),
    act: async (scope: OpScope, cardId: string, a: Omit<OpMap["inbox_act"]["input"], "card_id">): Promise<Card> => (await run(scope, "inbox_act", { ...a, card_id: cardId })).card,
    editDraft: async (scope: OpScope, cardId: string, fields: Record<string, string>, expectedVersion: number, key: string): Promise<Card> =>
      (await run(scope, "inbox_edit_draft", { card_id: cardId, fields, expected_version: expectedVersion, idempotency_key: key })).card,
  };
}
