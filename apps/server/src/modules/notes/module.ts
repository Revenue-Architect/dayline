import { NoteCreateInput, NoteDeleteInput, NoteListInput, NoteRestoreInput, NoteUpdateInput, notesManifest, type Note } from "@dayline/contracts";
import type { Db, Tx } from "../../db/pool.js";
import { AppError } from "../../core/errors.js";
import { inTrash, liveRecord, sameVersion } from "../../core/records.js";
import { newId } from "../../core/ids.js";
import { defineOp, type ServerModule } from "../../core/operations.js";

interface Row { id: string; title: string; body: string; version: number; created_by: string; created_at: string; updated_at: string; deleted_at: string | null }
const toNote = (r: Row): Note => ({ id: r.id, ref: `notes:note:${r.id}`, title: r.title, body: r.body, version: r.version, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at, deletedAt: r.deleted_at });

/** Notes: Markdown notes, searchable through workspace_search, readable through workspace_get_context. */
export function notesModule(): ServerModule {
  return {
    manifest: notesManifest,
    trash: [{ type: "notes:note", table: "notes" }],
    guide: "Read a note with workspace_get_context(ref). When you are woken because a note was created or changed, read it; for each commitment or follow-up it contains that is not already a task linked to it (tasks_list linked_to: the note's ref), create a task linked to the note with kind \"source\". Then publish one Inbox card summarising what you created, with dedupe_key \"notes-followups:<note id>\". If there is nothing to do, do nothing. Only edit a note's text when the user asks you to.",
    operations: [
      defineOp({
        name: "notes_create", module: "notes", effect: "write", actors: ["human", "agent"], input: NoteCreateInput,
        tool: { description: "Create a Markdown note." },
        handler: async ({ tx, scope }, input) => {
          const r = await tx.query<Row>("insert into notes(workspace_id,id,title,body,created_by) values ($1,$2,$3,$4,$5) returning *", [scope.workspaceId, newId("not"), input.title, input.body, scope.actor]);
          const note = toNote(r.rows[0]!);
          return { result: { note }, changes: [{ verb: "notes.note.created", ref: note.ref, title: note.title }] };
        },
      }),
      defineOp({
        name: "notes_update", module: "notes", effect: "write", actors: ["human", "agent"], input: NoteUpdateInput,
        tool: { description: "Change a note's title or body. Needs the note's current version. Only when the user asks." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<Row>("select * from notes where workspace_id=$1 and id=$2 for update", [scope.workspaceId, input.note_id])).rows[0];
          liveRecord(cur, "note");
          sameVersion(cur, input.expected_version, "note");
          const r = await tx.query<Row>("update notes set title=$3, body=$4, version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *",
            [scope.workspaceId, cur.id, input.title ?? cur.title, input.body ?? cur.body]);
          const note = toNote(r.rows[0]!);
          return { result: { note }, changes: [{ verb: "notes.note.updated", ref: note.ref, title: note.title }] };
        },
      }),
      defineOp({
        name: "notes_delete", module: "notes", effect: "write", actors: ["human", "agent"], input: NoteDeleteInput,
        tool: { description: "Move a note to trash for 30 days. Needs its current version. Only when the user asks." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<Row>("select * from notes where workspace_id=$1 and id=$2 for update", [scope.workspaceId, input.note_id])).rows[0];
          liveRecord(cur, "note");
          sameVersion(cur, input.expected_version, "note");
          const r = await tx.query<Row>(
            "update notes set deleted_at=now(), version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *",
            [scope.workspaceId, cur.id],
          );
          const note = toNote(r.rows[0]!);
          return { result: { note }, changes: [{ verb: "notes.note.deleted", ref: note.ref, title: note.title, before: { version: cur.version }, after: { title: note.title, version: note.version, deletedAt: note.deletedAt } }] };
        },
      }),
      defineOp({
        name: "notes_restore", module: "notes", effect: "write", actors: ["human", "agent"], input: NoteRestoreInput,
        tool: { description: "Restore a trashed note. Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<Row>("select * from notes where workspace_id=$1 and id=$2 for update", [scope.workspaceId, input.note_id])).rows[0];
          if (!cur) throw new AppError("NOT_FOUND", "note not found");
          inTrash(cur, "note");
          sameVersion(cur, input.expected_version, "note");
          const r = await tx.query<Row>(
            "update notes set deleted_at=null, version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *",
            [scope.workspaceId, cur.id],
          );
          const note = toNote(r.rows[0]!);
          return { result: { note }, changes: [{ verb: "notes.note.restored", ref: note.ref, title: note.title, before: { version: cur.version }, after: { title: note.title, version: note.version } }] };
        },
      }),
      defineOp({
        // People list notes in the app; the agent finds them through workspace_search, so there is no tool.
        name: "notes_list", module: "notes", effect: "read", actors: ["human"], input: NoteListInput,
        handler: async ({ tx, scope }, input) => {
          const r = input.in_trash
            ? await tx.query<Row>("select * from notes where workspace_id=$1 and deleted_at is not null order by deleted_at desc, updated_at desc limit $2", [scope.workspaceId, input.limit])
            : await tx.query<Row>("select * from notes where workspace_id=$1 and deleted_at is null order by updated_at desc limit $2", [scope.workspaceId, input.limit]);
          return { result: { notes: r.rows.map(toNote) } };
        },
      }),
    ],
    resolveRef: async (db: Db | Tx, ws, type, id) => {
      if (type !== "note") return null;
      const r = (await db.query<Row>("select * from notes where workspace_id=$1 and id=$2 and deleted_at is null", [ws, id])).rows[0];
      if (!r) return null;
      const n = toNote(r);
      return { ref: n.ref, title: n.title, summary: n.body.slice(0, 200), record: n };
    },
    search: async (db, ws, q, limit) => {
      const r = await db.query<Row & { snippet: string }>(
        `select *, ts_headline('simple', body, websearch_to_tsquery('simple', $2), 'MaxWords=24, MinWords=8') as snippet
           from notes where workspace_id=$1 and deleted_at is null and search @@ websearch_to_tsquery('simple', $2)
          order by ts_rank(search, websearch_to_tsquery('simple', $2)) desc, updated_at desc limit $3`, [ws, q, limit]);
      return r.rows.map((row) => ({ ref: `notes:note:${row.id}`, title: row.title, snippet: row.snippet, updatedAt: row.updated_at }));
    },
  };
}
