import { AppError } from "./errors.js";

/**
 * The checks every module runs on a record it has already loaded (and locked, when it writes). Each module
 * keeps its own query; these only decide what a missing, trashed or stale row answers. `noun` names the
 * record in the message ("task", "dashboard").
 */

/** Missing, or in the trash: NOT_FOUND "<noun> not found". */
export function liveRecord<T extends { deleted_at: unknown }>(row: T | null | undefined, noun: string): asserts row is T {
  if (!row || row.deleted_at) throw new AppError("NOT_FOUND", `${noun} not found`);
}

/** Restoring needs a record in the trash: CONFLICT_STATE "<noun> is not in trash". */
export function inTrash(row: { deleted_at: unknown }, noun: string): void {
  if (!row.deleted_at) throw new AppError("CONFLICT_STATE", `${noun} is not in trash`);
}

/** Optimistic concurrency: the caller's version must be the stored one, or CONFLICT_STATE with the current version. */
export function sameVersion(row: { version: number }, expected: number, noun: string): void {
  if (row.version !== expected) throw new AppError("CONFLICT_STATE", `the ${noun} changed since you read it; read it again`, { current_version: row.version });
}
