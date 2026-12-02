import { z } from "zod";

/** dayline_context v1 (PRD §9.1): identifies what is on screen; never the data itself. */
export const DaylineContextV1 = z.object({
  v: z.literal(1),
  workspace: z.string().max(120),
  surface: z.string().max(40),
  selected: z
    .object({
      kind: z.string().max(80),
      id: z.string().max(300),
      title: z.string().max(200).optional(),
      start: z.string().max(40).optional(),
      external_url: z.string().max(2000).optional(),
    })
    .optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  timezone: z.string().max(64),
  user: z.string().max(120).optional(),
});
export type DaylineContextV1 = z.infer<typeof DaylineContextV1>;

export const MAX_CONTEXT_BYTES = 1024;
