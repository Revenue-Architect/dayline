import { z } from "zod";
import { ExpectedVersion, IdempotencyKey, type ModuleManifest } from "./core.js";

/** Dashboards: saved OpenUI programs with live Dayline data, pinned to Today and the rail (ADR-042). */
export const viewsManifest: ModuleManifest = {
  id: "views",
  title: "Dashboards",
  summary: "Live dashboards: saved layouts of charts, tables, metrics and forms that read Dayline's data each time they open. You or the agent build them; pin the ones you use.",
  dependsOn: [],
  entities: [{ type: "views:view", title: "Dashboard" }],
  events: ["views.view.created", "views.view.updated", "views.view.pinned", "views.view.deleted"],
};

export interface View {
  id: string;
  ref: string;
  title: string;
  /** OpenUI Lang, checked against Dayline's library like a card body. */
  program: string;
  pinned: boolean;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
const Program = z.string().min(1).max(60_000);
const ViewId = z.string().min(1).max(64);
export const ViewListInput = z.object({ pinned: z.boolean().optional(), limit: z.number().int().min(1).max(100).default(50) });
export const ViewGetInput = z.object({ view_id: ViewId });
export const ViewCreateInput = z.object({ title: z.string().trim().min(1).max(120), program: Program, pinned: z.boolean().optional(), idempotency_key: IdempotencyKey.optional() });
/** Either the whole program, or an edit-mode patch (only the changed statements; `name = null` deletes one). */
export const ViewUpdateInput = z.object({
  view_id: ViewId,
  expected_version: ExpectedVersion,
  title: z.string().trim().min(1).max(120).optional(),
  program: Program.optional(),
  patch: Program.optional(),
  idempotency_key: IdempotencyKey.optional(),
}).refine((v) => !(v.program && v.patch), { message: "give program or patch, not both" });
export const ViewPinInput = z.object({ view_id: ViewId, expected_version: ExpectedVersion, pinned: z.boolean(), idempotency_key: IdempotencyKey.optional() });
export const ViewDeleteInput = z.object({ view_id: ViewId, expected_version: ExpectedVersion, idempotency_key: IdempotencyKey.optional() });

/** Dashboards' operations: wire input and result (C1). */
export interface ViewsOps {
  views_list: { input: z.input<typeof ViewListInput>; output: { views: View[] } };
  views_get: { input: z.input<typeof ViewGetInput>; output: { view: View } };
  views_create: { input: z.input<typeof ViewCreateInput>; output: { view: View } };
  views_update: { input: z.input<typeof ViewUpdateInput>; output: { view: View } };
  views_pin: { input: z.input<typeof ViewPinInput>; output: { view: View } };
  views_delete: { input: z.input<typeof ViewDeleteInput>; output: { ok: true } };
}
