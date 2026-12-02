import { AppsListInput, appsManifest } from "@dayline/contracts";
import type { McpApps } from "../../core/mcp-apps.js";
import { defineOp, type ServerModule } from "../../core/operations.js";

/** MCP Apps (ADR-042): what the agent may place with McpApp(server, tool, args) in generated UI. */
export function appsModule(apps: () => McpApps | null): ServerModule {
  return {
    manifest: appsManifest,
    guide: "Other MCP servers the person added can show their own widgets in Dayline. List them with apps_list; show one inside a card body, chat block or dashboard with McpApp(\"<server label>\", \"<tool>\", {args}). Use only servers and tools apps_list returns.",
    operations: [defineOp({
      name: "apps_list", module: "apps", effect: "read", actors: ["human", "agent"], input: AppsListInput,
      tool: { description: "List the MCP servers the person added and their tools that come with a widget (for McpApp in generated UI)." },
      direct: async (scope) => {
        const a = apps();
        if (!a) return { servers: [] };
        const servers = await a.list(scope.workspaceId);
        return {
          servers: await Promise.all(servers.map(async (s) => {
            try { return { label: s.label, tools: await a.tools(scope.workspaceId, s.id) }; }
            catch (e) { return { label: s.label, tools: [], error: e instanceof Error ? e.message : String(e) }; }
          })),
        };
      },
    })],
  };
}
