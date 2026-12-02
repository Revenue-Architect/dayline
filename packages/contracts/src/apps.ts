import { z } from "zod";
import type { ModuleManifest } from "./core.js";

/** MCP Apps from servers the person added (ADR-042): widgets a card, chat block or dashboard can show. */
export const appsManifest: ModuleManifest = {
  id: "apps",
  title: "MCP Apps",
  summary: "Widgets from other MCP servers you add in Settings, shown inside cards, chat and dashboards.",
  dependsOn: [],
  entities: [],
  events: [],
};

export const AppsListInput = z.object({});

/** A tool of an added MCP server that comes with a widget. */
export interface McpAppTool { name: string; description: string | null; resourceUri: string }
/** apps_list: each added server's widget tools, or why they could not be listed. */
export interface AppsListResult { servers: { label: string; tools: McpAppTool[]; error?: string }[] }

/** MCP Apps' operations: wire input and result (C1). */
export interface AppsOps {
  apps_list: { input: z.input<typeof AppsListInput>; output: AppsListResult };
}
