/**
 * A tiny MCP App server for testing Dayline as an MCP Apps host (ADR-042), with no outside network:
 * one tool, `count_tasks_widget`, whose widget (ui://demo/counter) shows the tool's result and has a
 * button that calls the server's `add_one` tool back through the host. The widget speaks the MCP Apps
 * messages by hand (ui/initialize, tool input and result, tools/call, size), so it checks the host's
 * bridge rather than a library talking to itself.
 *
 * Run: npx tsx scripts/demo-mcp-app.ts [port]   (default 4610; add it in Settings → MCP Apps)
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { serve } from "@hono/node-server";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema, SubscribeRequestSchema, UnsubscribeRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const URI = "ui://demo/counter";
const MIME = "text/html;profile=mcp-app";
const WIDGET = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:14px system-ui;margin:0;padding:14px;color:#181818}button{font:inherit;padding:6px 12px;border-radius:8px;border:1px solid #ccc;background:#fff;cursor:pointer}
#n{font-size:28px;font-weight:700;margin:6px 0}</style></head><body>
<div>Demo counter</div><div id="n">…</div><button id="b">Add one</button><div id="log"></div>
<script>
let id=0;const wait=new Map();
const send=(m)=>parent.postMessage(m,"*");
const req=(method,params)=>new Promise((res,rej)=>{const i=++id;wait.set(i,{res,rej});send({jsonrpc:"2.0",id:i,method,params});});
const show=(r)=>{const t=(r.content||[]).find(c=>c.type==="text");document.getElementById("n").textContent=r.structuredContent&&"count" in r.structuredContent?r.structuredContent.count:(t?t.text:"?");};
window.addEventListener("message",(e)=>{const m=e.data;if(!m||m.jsonrpc!=="2.0")return;
  if(m.id!==undefined&&wait.has(m.id)){const w=wait.get(m.id);wait.delete(m.id);m.error?w.rej(m.error):w.res(m.result);return;}
  if(m.method==="ui/notifications/tool-result")show(m.params);
  if(m.method==="ui/notifications/tool-input")document.getElementById("log").textContent="input "+JSON.stringify(m.params.arguments||{});
});
req("ui/initialize",{appInfo:{name:"demo",version:"1"},appCapabilities:{},protocolVersion:"2026-01-26"}).then(()=>{send({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}});send({jsonrpc:"2.0",method:"ui/notifications/size-changed",params:{height:document.body.scrollHeight}});});
document.getElementById("b").onclick=()=>{const cur=Number(document.getElementById("n").textContent)||0;req("tools/call",{name:"add_one",arguments:{n:cur}}).then(show);};
</script></body></html>`;

type DemoReadThreadArgs = { thread?: string; after?: string; page?: string };
type DemoReadThreadResult = { status?: number; structuredContent?: Record<string, unknown> };
export type DemoReadThreadHandler = (args: DemoReadThreadArgs) => DemoReadThreadResult | Promise<DemoReadThreadResult>;

function mcp(readOverride?: Record<string, unknown>): Server {
  const s = new Server({ name: "demo-mcp-app", version: "1.0.0" }, { capabilities: { tools: {}, resources: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name:"read_thread", annotations:{readOnlyHint:true}, inputSchema:{type:"object",properties:{thread:{type:"string"},after:{type:"string"},page:{type:"string"}}} },
      { name: "count_tasks_widget", description: "Show a counter starting at n.", inputSchema: { type: "object", properties: { n: { type: "number" } } }, _meta: { ui: { resourceUri: URI } } },
      { name: "add_one", description: "Add one to n.", inputSchema: { type: "object", properties: { n: { type: "number" } } } },
    ],
  }));
  s.setRequestHandler(CallToolRequestSchema, async (r) => {
    if (r.params.name === "read_thread") {
      const structuredContent = readOverride ?? {messages:[{id:"m1",author:"client@example.test",threadId:r.params.arguments?.thread}],cursor:"m1"};
      return {content:[],structuredContent};
    }
    const n = Number((r.params.arguments as { n?: number } | undefined)?.n ?? 0);
    const count = r.params.name === "add_one" ? n + 1 : n;
    return { content: [{ type: "text", text: String(count) }], structuredContent: { count } };
  });
  s.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: URI, name: "Counter", mimeType: MIME }] }));
  s.setRequestHandler(ReadResourceRequestSchema, async () => ({ contents: [{ uri: URI, mimeType: MIME, text: WIDGET, _meta: { ui: { csp: { resourceDomains: [], connectDomains: [] } } } }] }));
  return s;
}

/** Starts the demo on `port`; `token`, when given, is required as a bearer token. */
export function startDemoMcpApp(port: number, token?: string, onReadThread?: DemoReadThreadHandler): Promise<HttpServer> {
  const http = createServer(async (req, res) => {
    if (token && req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    let readOverride: Record<string, unknown> | undefined;
    if (onReadThread && body) {
      try {
        const parsed = JSON.parse(body.toString("utf8")) as { method?: string; params?: { name?: string; arguments?: DemoReadThreadArgs } };
        if (parsed.method === "tools/call" && parsed.params?.name === "read_thread") {
          const custom = await onReadThread(parsed.params.arguments ?? {});
          if (custom.status && custom.status >= 400) {
            res.writeHead(custom.status, { "content-type": "application/json" }).end(JSON.stringify({ error: "Upstream unavailable" }));
            return;
          }
          readOverride = custom.structuredContent;
        }
      } catch { /* non-JSON body handled by transport */ }
    }
    const boundPort = (http.address() as { port: number } | null)?.port || port;
    const request = new Request(`http://127.0.0.1:${boundPort}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body });
    const server = mcp(readOverride);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const out = await transport.handleRequest(request);
    res.writeHead(out.status, Object.fromEntries(out.headers.entries()));
    res.end(Buffer.from(await out.arrayBuffer()));
    void transport.close(); void server.close();
  });
  return new Promise((resolve) => http.listen(port, "127.0.0.1", () => resolve(http)));
}

if (process.argv[1]?.endsWith("demo-mcp-app.ts")) {
  const port = Number(process.argv[2] ?? 4610);
  void startDemoMcpApp(port).then(() => console.log(`demo MCP App server on http://127.0.0.1:${port}/mcp`));
}

/** A JSON resource a watch can subscribe to (MCP resources/subscribe, protocol 2025-11-25). */
export const PROPOSAL_URI = "resource://demo/proposal/42";

export interface StatefulDemoMcpApp {
  url: string;
  /** Replace the resource and tell every subscribed session. */
  update: (data: Record<string, unknown>) => Promise<void>;
  /** Tell every session the tool list changed. */
  toolsChanged: () => Promise<void>;
  /** Close every session, as a restart does: old session ids answer 404. */
  restart: () => Promise<void>;
  stats: () => { sessions: number; subscriptions: number; reads: number; listTools: number };
  close: () => Promise<void>;
}

/**
 * A stateful MCP server with sessions, a GET event stream and resource subscriptions, for testing retained
 * subscriptions. `subscribe: false` answers GET with 405 and leaves the capability out, like a stateless server.
 */
export async function startStatefulDemoMcpApp(opts: { subscribe?: boolean } = {}): Promise<StatefulDemoMcpApp> {
  const subscribe = opts.subscribe !== false;
  let data: Record<string, unknown> = { status: "sent", lastReplyId: null, updatedAt: new Date(0).toISOString() };
  let reads = 0, listTools = 0;
  const sessions = new Map<string, { server: Server; transport: WebStandardStreamableHTTPServerTransport; uris: Set<string> }>();
  const open = async () => {
    const uris = new Set<string>();
    const server = new Server({ name: "demo-mcp-stateful", version: "1.0.0" },
      { capabilities: { tools: { listChanged: true }, resources: subscribe ? { subscribe: true } : {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => { listTools++; return { tools: [] }; });
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: PROPOSAL_URI, name: "Proposal 42", mimeType: "application/json" }] }));
    server.setRequestHandler(ReadResourceRequestSchema, async () => {
      reads++;
      return { contents: [{ uri: PROPOSAL_URI, mimeType: "application/json", text: JSON.stringify(data) }] };
    });
    if (subscribe) {
      server.setRequestHandler(SubscribeRequestSchema, async (r) => { uris.add(r.params.uri); return {}; });
      server.setRequestHandler(UnsubscribeRequestSchema, async (r) => { uris.delete(r.params.uri); return {}; });
    }
    const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { sessions.set(id, { server, transport, uris }); },
      onsessionclosed: (id) => { sessions.delete(id); },
    });
    await server.connect(transport);
    return transport;
  };
  const http = serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    if (req.method === "GET" && !subscribe) return new Response(null, { status: 405 });
    const id = req.headers.get("mcp-session-id");
    if (id) {
      const s = sessions.get(id);
      return s ? s.transport.handleRequest(req) : new Response(JSON.stringify({ error: "Session not found" }), { status: 404 });
    }
    return (await open()).handleRequest(req);
  } });
  await new Promise((ok) => http.once("listening", ok));
  const closeSessions = async () => {
    const all = [...sessions.values()];
    sessions.clear();
    await Promise.all(all.map((s) => s.server.close().catch(() => {})));
  };
  return {
    url: `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`,
    update: async (next) => {
      data = { ...data, ...next };
      await Promise.all([...sessions.values()].filter((s) => s.uris.has(PROPOSAL_URI)).map((s) => s.server.sendResourceUpdated({ uri: PROPOSAL_URI })));
    },
    toolsChanged: async () => { await Promise.all([...sessions.values()].map((s) => s.server.sendToolListChanged())); },
    restart: closeSessions,
    stats: () => ({ sessions: sessions.size, subscriptions: [...sessions.values()].reduce((n, s) => n + s.uris.size, 0), reads, listTools }),
    close: async () => { await closeSessions(); await new Promise<void>((ok) => http.close(() => ok())); },
  };
}
