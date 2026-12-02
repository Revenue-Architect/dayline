import type { EntityRecordMap, LinkedRecord, WorkspaceContextResult } from "@dayline/contracts";
import { api } from "./api";

export type EntityType = keyof EntityRecordMap;

/** workspace_get_context for one entity type: the found result's `record` is that module's record. */
export type ContextOf<E extends EntityType> =
  | Extract<WorkspaceContextResult, { found: false }>
  | (Extract<WorkspaceContextResult, { found: true }> & { record: EntityRecordMap[E] });

/** Reads a record and its links by entity type (`"tasks:task"`) and id. */
export function contextOf<E extends EntityType>(ws: string, entity: E, id: string): Promise<ContextOf<E>> {
  // The server types `record` as unknown; EntityRecordMap states what each module's resolver returns for it.
  return api.op(ws, "workspace_get_context", { ref: `${entity}:${id}` }) as Promise<ContextOf<E>>;
}

/** The record, when it was found. */
export const recordOf = <R,>(c: { found: false } | { found: true; record: R } | undefined): R | undefined => (c?.found ? c.record : undefined);

/** The records linked to it, when it was found. */
export const linkedOf = (c: WorkspaceContextResult | undefined): LinkedRecord[] => (c?.found ? c.linked : []);
