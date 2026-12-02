import { test } from "node:test";
import assert from "node:assert";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

test("forwards requests with the bearer and relays JSON responses", async () => {
  let seenAuth = "";
  const srv = createServer((req, res) => {
    seenAuth = req.headers.authorization ?? "";
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      const m = JSON.parse(body);
      if (m.id === undefined) { res.writeHead(202).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { ok: true, echo: m.method } }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/mcp`;
  const child = spawn(process.execPath, [fileURLToPath(new URL("./bin.mjs", import.meta.url))], { env: { ...process.env, DAYLINE_MCP_URL: url, DAYLINE_MCP_TOKEN: "dlm_test" } });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) + "\n");
  child.stdin.end();
  await new Promise((r) => child.on("exit", r));
  srv.close();
  assert.equal(seenAuth, "Bearer dlm_test");
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines, [{ jsonrpc: "2.0", id: 7, result: { ok: true, echo: "tools/list" } }]);
});
