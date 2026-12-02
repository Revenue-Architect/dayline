#!/usr/bin/env node
// @dayline/mcp-stdio: stdio JSON-RPC ⇄ Dayline Streamable HTTP /mcp (spec §8.4).
// Zero dependencies. Static bearer from env; never falls back to OAuth.
// Env: DAYLINE_MCP_URL (e.g. http://127.0.0.1:4400/mcp), DAYLINE_MCP_TOKEN (dlm_…).
const URL_ = process.env.DAYLINE_MCP_URL;
const TOKEN = process.env.DAYLINE_MCP_TOKEN;
if (!URL_ || !TOKEN) { process.stderr.write("dayline-mcp-stdio: set DAYLINE_MCP_URL and DAYLINE_MCP_TOKEN\n"); process.exit(2); }

let buffer = "";
let pending = 0;
let closed = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    if (line) forward(line);
  }
});
process.stdin.on("end", () => { closed = true; maybeExit(); });

function maybeExit() { if (closed && pending === 0) process.exit(0); }
function out(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }

async function forward(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const isRequest = msg && msg.id !== undefined && msg.method;
  pending++;
  try {
    const res = await fetch(URL_, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN}` },
      body: line,
    });
    if (res.status === 202 || res.status === 204) return; // notification accepted
    const text = await res.text();
    if (!res.ok) {
      if (isRequest) out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `Dayline returned HTTP ${res.status}`, data: text.slice(0, 500) } });
      return;
    }
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("text/event-stream")) {
      for (const block of text.split("\n\n")) {
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (data) out(JSON.parse(data));
      }
    } else if (text.trim()) {
      const parsed = JSON.parse(text);
      for (const m of Array.isArray(parsed) ? parsed : [parsed]) out(m);
    }
  } catch (e) {
    if (isRequest) out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `Dayline unreachable: ${e?.message ?? e}` } });
  } finally {
    pending--; maybeExit();
  }
}
