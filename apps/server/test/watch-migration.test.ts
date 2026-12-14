import { beforeAll, describe, expect, inject, it } from "vitest";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { testDb } from "./helpers.js";
import { migrate } from "../src/db/migrate.js";
import { createPool, type Db } from "../src/db/pool.js";

let admin: Db;
beforeAll(async () => { admin = await testDb(); });

describe("0021 watches migration", () => {
  it("upgrades existing cards and enforces workspace-scoped watch data", async () => {
    const dbName = `dayline_0021_${randomBytes(4).toString("hex")}`;
    await admin.query(`create database ${dbName}`);
    const url = new URL(inject("dbUrl")); url.pathname = `/${dbName}`;
    const db = createPool(url.toString());
    const dir = await mkdtemp(join(tmpdir(), "dayline-0021-"));
    const src = fileURLToPath(new URL("../src/db/migrations/", import.meta.url));
    try {
      const files = (await readdir(src)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
      for (const file of files.filter((f) => f < "0021_watches.sql")) await copyFile(join(src, file), join(dir, file));
      await migrate(db, { migrationsDir: dir });

      await db.query("insert into workspaces(id,name) values ('ws_a','A'),('ws_b','B')");
      await db.query("insert into cards(workspace_id,id,kind,state,dedupe_key,title,source,created_by) values ('ws_a','old_card','draft','open','old','Old card','{}','agent:test')");
      await db.query("insert into tasks(workspace_id,id,title,created_by) values ('ws_a','task_a','Task A','human:test')");

      const migration = "0021_watches.sql";
      await copyFile(join(src, migration), join(dir, migration));
      expect(await migrate(db, { migrationsDir: dir })).toEqual([migration]);
      expect((await db.query("select watch_work_id, watch_revision, title from cards where workspace_id='ws_a' and id='old_card'")).rows[0]).toEqual({ watch_work_id: null, watch_revision: null, title: "Old card" });

      await db.query(`insert into watches(workspace_id,id,task_id,watch_key,title,source)
        values ('ws_a','watch_a','task_a','proposal:alex','Alex proposal','mcp'),
               ('ws_b','watch_b',null,'proposal:alex','Other workspace','local')`);
      await expect(db.query("insert into watches(workspace_id,id,task_id,watch_key,title,source) values ('ws_b','bad_task','task_a','bad','Cross-tenant task','mcp')")).rejects.toThrow();
      await expect(db.query("insert into watches(workspace_id,id,watch_key,title,source) values ('ws_a','duplicate','proposal:alex','Duplicate','mcp')")).rejects.toThrow();

      await db.query("insert into watch_events(workspace_id,watch_id,event_id) values ('ws_a','watch_a','evt_1')");
      await expect(db.query("insert into watch_events(workspace_id,watch_id,event_id) values ('ws_a','watch_a','evt_1')")).rejects.toThrow();
      await db.query(`insert into watch_work(workspace_id,id,watch_id,revision,reason)
        values ('ws_a','work_a','watch_a',1,'Reply condition changed')`);
      await db.query(`insert into cards(workspace_id,id,kind,state,dedupe_key,title,source,created_by,watch_work_id,watch_revision)
        values ('ws_a','draft_a','draft','open','conditional:1','Conditional draft','{}','agent:test','work_a',1)`);
      await expect(db.query(`insert into cards(workspace_id,id,kind,state,dedupe_key,title,source,created_by,watch_work_id,watch_revision)
        values ('ws_a','draft_bad','draft','open','conditional:2','Wrong revision','{}','agent:test','work_a',2)`)).rejects.toThrow();

      await db.query("delete from tasks where workspace_id='ws_a' and id='task_a'");
      expect((await db.query("select task_id from watches where workspace_id='ws_a' and id='watch_a'")).rows[0].task_id).toBeNull();
      await db.query("delete from watches where workspace_id='ws_a' and id='watch_a'");
      expect((await db.query("select watch_work_id,watch_revision from cards where workspace_id='ws_a' and id='draft_a'")).rows[0]).toEqual({ watch_work_id: null, watch_revision: null });
    } finally {
      await db.end();
      await admin.query(`drop database ${dbName}`);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
