import { z } from "zod";
import { ExpectedVersion, IdempotencyKey, type ModuleManifest } from "./core.js";

export const notesManifest: ModuleManifest = {
  id: "notes",
  title: "Notes",
  summary: "Plain notes in Markdown: meeting notes, ideas, references. Searchable, and linkable to tasks and cards.",
  dependsOn: [],
  entities: [{ type: "notes:note", title: "Note" }],
  events: ["notes.note.created", "notes.note.updated", "notes.note.deleted", "notes.note.restored"],
  wakeOn: ["notes.note.created", "notes.note.updated"],
};

export interface Note {
  id: string; ref: string; title: string; body: string; version: number; createdBy: string; createdAt: string; updatedAt: string; deletedAt: string | null;
}
export const NOTE_BODY_LIMIT = 100_000;
export const NoteCreateInput = z.object({
  title: z.string().min(1).max(300),
  body: z.string().max(NOTE_BODY_LIMIT).default(""),
  idempotency_key: IdempotencyKey.optional(),
});
export const NoteUpdateInput = z.object({
  note_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  title: z.string().min(1).max(300).optional(),
  body: z.string().max(NOTE_BODY_LIMIT).optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const NoteListInput = z.object({
  in_trash: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const NoteDeleteInput = z.object({
  note_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  idempotency_key: IdempotencyKey.optional(),
});
export const NoteRestoreInput = z.object({
  note_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  idempotency_key: IdempotencyKey.optional(),
});

/** Notes' operations: wire input and result (C1). */
export interface NotesOps {
  notes_create: { input: z.input<typeof NoteCreateInput>; output: { note: Note } };
  notes_update: { input: z.input<typeof NoteUpdateInput>; output: { note: Note } };
  notes_delete: { input: z.input<typeof NoteDeleteInput>; output: { note: Note } };
  notes_restore: { input: z.input<typeof NoteRestoreInput>; output: { note: Note } };
  notes_list: { input: z.input<typeof NoteListInput>; output: { notes: Note[] } };
}
