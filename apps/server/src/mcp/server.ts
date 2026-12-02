import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Db } from "../db/pool.js";
import { resolveMcpToken, type McpPrincipal } from "../core/mcp-tokens.js";
import { AppError, zodMessage } from "../core/errors.js";
import type { OperationRunner } from "../core/operations.js";
import { HOUSE_RULES } from "../core/house-rules.js";
import { log } from "../core/log.js";

/** House rules as MCP server instructions (spec §5.3). Talon and Hermes don't pass them to the model, so workspace_guide serves them too (ADR-028). */
const INSTRUCTIONS = "You are working inside Dayline, the user's calm workspace. Call workspace_guide first. Rules:\n" + HOUSE_RULES.map((r, i) => `${i + 1}. ${r}`).join("\n");

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data as Record<string, unknown> });
const fail = (e: unknown) => {
  const err = e instanceof AppError ? { ok: false, code: e.code, message: e.message, details: e.details } : e instanceof z.ZodError
    ? { ok: false, code: "VALIDATION", message: zodMessage(e.issues) }
    : { ok: false, code: "INTERNAL", message: "internal error" };
  if (!(e instanceof AppError) && !(e instanceof z.ZodError)) log.error("mcp tool failed", { err: String(e) });
  return { content: [{ type: "text" as const, text: JSON.stringify(err) }], isError: true };
};

const PING = { name: "dayline_ping", description: "Check that Dayline is reachable from this agent. Optional note, e.g. 'background:meeting-prep'.", inputSchema: { type: "object" as const, properties: { note: { type: "string", maxLength: 200 } } } };

/**
 * One MCP server per request (stateless Streamable HTTP, spec §5). The tool list is built per request
 * from enabled modules and this token's grants (ADR-027). A call is never trusted to the list the
 * agent may have cached: it goes through runOperation, which refuses a turned-off module or a missing
 * grant with a message the model can act on.
 */
/** Where the MCP Apps widget comes from: the built web app and the address its assets are served at (ADR-042). */
export interface WidgetSource { origin: string; webDist: string }
const WIDGET_URI = "ui://dayline/record";
const WIDGET_MIME = "text/html;profile=mcp-app";
/** Tools whose result the widget can show: a card, or a dashboard. */
const WIDGET_TOOLS = new Set(["inbox_get", "views_get"]);

/**
 * The widget page for this token: the built page, its relative asset URLs pointed at the public address,
 * and the operations this token may run (so the widget's generated UI knows what only reads).
 */
async function widgetHtml(apps: WidgetSource, p: McpPrincipal, runner: OperationRunner): Promise<string> {
  const page = readFileSync(join(apps.webDist, "widget", "widget.html"), "utf8");
  const ops = (await runner.agentTools(p)).map(({ op }) => ({ name: op.name, effect: op.effect }));
  // `<` escaped, so nothing in the JSON can close the script element.
  const boot = JSON.stringify({ origin: apps.origin, ops }).replace(/</g, "\\u003c");
  return page
    .replace(/(src|href)="\.\/assets\//g, `$1="${apps.origin}/widget/assets/`)
    .replace("<head>", `<head>\n    <script>window.__DAYLINE__ = ${boot};</script>`);
}

function buildMcpServer(p: McpPrincipal, runner: OperationRunner, apps?: WidgetSource): Server {
  const server = new Server({ name: "dayline", version: "0.1.0" }, { capabilities: apps ? { tools: {}, resources: {} } : { tools: {} }, instructions: INSTRUCTIONS });
  const scope = { workspaceId: p.workspaceId, actor: p.actor, role: "agent" as const, principal: p };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = (await runner.agentTools(p)).map(({ op }) => ({
      name: op.name,
      description: op.tool!.description,
      inputSchema: z.toJSONSchema(op.input, { io: "input", unrepresentable: "any" }) as { type: "object"; properties?: Record<string, unknown> },
      ...(apps && WIDGET_TOOLS.has(op.name) ? { _meta: { ui: { resourceUri: WIDGET_URI }, "ui/resourceUri": WIDGET_URI } } : {}),
    }));
    return { tools: [PING, ...tools] };
  });

  if (apps) {
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [{ uri: WIDGET_URI, name: "Dayline record", description: "A Dayline Inbox card or dashboard, drawn by Dayline.", mimeType: WIDGET_MIME }],
    }));
    server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
      if (req.params.uri !== WIDGET_URI) throw new AppError("NOT_FOUND", `no resource ${req.params.uri}`);
      return {
        contents: [{
          uri: WIDGET_URI, mimeType: WIDGET_MIME, text: await widgetHtml(apps, p, runner),
          // Its scripts, styles and fonts come from Dayline's own address; it fetches nothing itself (calls go through the host).
          _meta: { ui: { csp: { resourceDomains: [apps.origin], connectDomains: [] }, prefersBorder: true } },
        }],
      };
    });
  }

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    if (name === PING.name) {
      const note = typeof args?.note === "string" ? args.note.slice(0, 200) : null;
      return ok({ ok: true, workspace: p.workspaceId, actor: p.actor, note, server_time: new Date().toISOString() });
    }
    try {
      const { op } = runner.op(name);
      if (!op.tool) throw new AppError("NOT_FOUND", `no tool named ${name}`);
      return ok(await runner.run(scope, name, args ?? {}));
    } catch (e) { return fail(e); }
  });

  return server;
}

export async function handleMcp(req: Request, db: Db, runner: OperationRunner, apps?: WidgetSource): Promise<Response> {
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const principal = token ? await resolveMcpToken(db, token) : null;
  if (!principal) return new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "missing or invalid MCP token" } }), { status: 401, headers: { "content-type": "application/json" } });
  const server = buildMcpServer(principal, runner, apps);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    void transport.close(); void server.close();
  }
}
