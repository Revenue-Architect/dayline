import { z } from "zod";
import { EntityRef, LinkKind } from "./core.js";

/** The workspace tools' inputs (search, context, activity, links, the change feed). The workspace manifest stays server-side. */

/** workspace_guide input: `ui` asks for the generated-UI language instead of the everyday guide. */
export const WorkspaceGuideInput = z.object({ topic: z.enum(["ui"]).optional() });
export const WorkspaceSearchInput = z.object({
  query: z.string().min(1).max(200),
  modules: z.array(z.string().max(40)).max(10).optional(),
  limit: z.number().int().min(1).max(30).default(10),
});
export const WorkspaceContextInput = z.object({ ref: EntityRef });
/** A record's activity (FR-AI-2): its recent actions from the action log and the open Inbox cards linked to it. */
export const WorkspaceActivityInput = z.object({ ref: EntityRef, limit: z.number().int().min(1).max(50).default(15) });
export interface RecordActivity {
  ref: string;
  found: boolean;
  actions: { verb: string; actor: "human" | "agent" | "system" | "client"; title: string | null; at: string }[];
  openCards: { ref: string; id: string; title: string; kind: string; state: string; updatedAt: string }[];
}
export const WorkspaceLinkInput = z.object({ from: EntityRef, to: EntityRef, kind: LinkKind.default("related") });
/** `kind` is whatever the link was made with: a card's links carry their own kind (up to 40 characters), so any link a person can see can be removed. */
export const WorkspaceUnlinkInput = z.object({ from: EntityRef, to: EntityRef, kind: z.string().max(40).optional() });
export const WorkspaceChangesInput = z.object({
  /** Re-read from this cursor (a `cursor` value from an earlier call, or "0:0" for the start) instead of where this token left off. */
  since: z.string().regex(/^\d{1,20}:\d{1,20}$/, "a cursor from an earlier workspace_changes call, e.g. \"0:0\"").optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

/** Working hours: ISO weekdays (1 Monday … 7 Sunday) and a start and end as HH:MM, in the workspace's time zone. */
const HM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "a time as HH:MM");
export const WorkingHours = z.object({
  days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  start: HM,
  end: HM,
}).refine((v) => v.end > v.start, "end must be after start");
export type WorkingHours = z.infer<typeof WorkingHours>;
/** workspace_dates: what is dated across modules in a window (a month grid's span at most). */
export const WorkspaceDatesInput = z.object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) })
  .refine((v) => Date.parse(v.to) > Date.parse(v.from), "to must be after from")
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 62 * 86_400_000, "from and to may be at most 62 days apart");
/** A date a module holds: a task's deadline, a project's target or milestone, a deal's expected close, an invoice's due date. `date` is an instant, or YYYY-MM-DD for a date with no time. */
export interface DatedItem {
  ref: string; title: string; date: string; kind: string; module: string;
  /** A task due here already has a planned block (Calendar's load counts only the ones that do not). */
  planned?: boolean;
}

/** One row of the change feed (architecture §D.8): what changed, never the data itself. */
export interface Change { seq: number; verb: string; ref: string; title: string | null; actor: "human" | "agent" | "system" | "client"; at: string }

/** workspace_guide: the generated-UI language when asked for, otherwise the house rules and each enabled module with its tools. */
export type WorkspaceGuideResult =
  | { topic: "ui"; how_to: string }
  | { house_rules: string[]; modules: { id: string; title: string; summary: string; guide: string | null; tools: string[] }[]; workspace_tools: string[] };
/** A record linked to another, one hop, as the reader may see it. */
export interface LinkedRecord { ref: string; kind: string; direction: "out" | "in"; title: string }
/** workspace_get_context: the record, or that it is gone or its module is off. `record` is the module's own shape (see EntityRecordMap). */
export type WorkspaceContextResult =
  | { ref: string; found: false; note: string }
  | { ref: string; found: true; title: string; summary: string | null; record: unknown; linked: LinkedRecord[] };
/** One workspace_search hit, from the module that ranked it. */
export interface WorkspaceSearchHit { ref: string; title: string; snippet: string | null; updatedAt: string; module: string }
/** workspace_changes: a page of the feed, the cursor after it, whether more is waiting, and waiting work counts (Tasks: open_agent_tasks). */
export interface WorkspaceChangesResult { changes: Change[]; cursor: string; more: boolean; open_agent_tasks?: number }

/** The workspace tools: wire input and result (C1). */
export interface WorkspaceOps {
  workspace_guide: { input: z.input<typeof WorkspaceGuideInput>; output: WorkspaceGuideResult };
  workspace_get_context: { input: z.input<typeof WorkspaceContextInput>; output: WorkspaceContextResult };
  workspace_activity: { input: z.input<typeof WorkspaceActivityInput>; output: RecordActivity };
  workspace_search: { input: z.input<typeof WorkspaceSearchInput>; output: { results: WorkspaceSearchHit[] } };
  workspace_link: { input: z.input<typeof WorkspaceLinkInput>; output: { ok: true; created: boolean } };
  workspace_unlink: { input: z.input<typeof WorkspaceUnlinkInput>; output: { ok: true; removed: boolean } };
  workspace_changes: { input: z.input<typeof WorkspaceChangesInput>; output: WorkspaceChangesResult };
  workspace_dates: { input: z.input<typeof WorkspaceDatesInput>; output: { dates: DatedItem[] } };
  workspace_hours_set: { input: z.input<typeof WorkingHours>; output: { hours: WorkingHours } };
}
