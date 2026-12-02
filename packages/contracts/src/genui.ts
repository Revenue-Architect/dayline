import spec from "./openui-spec.json" with { type: "json" };

/**
 * The generated-UI library's spec (ADR-031), written by `pnpm --filter @dayline/web openui:spec` from
 * the same definition the browser renders with. The server parses card bodies against `schema` and
 * serves `prompt` from workspace_guide({topic: "ui"}).
 */
export const OPENUI_SPEC = spec as { root: string; schema: Record<string, unknown>; prompt: string };
