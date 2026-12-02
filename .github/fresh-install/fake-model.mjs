// A stand-in OpenAI-compatible model for the fresh-install check (.github/workflows/fresh-install.yml).
// On a user's message it calls Dayline's inbox_publish tool once, then answers FRESH-INSTALL-OK, so one
// chat turn proves model -> Talon -> Dayline MCP -> Inbox. Every request is logged for the job's output.
import { createServer } from "node:http";

const MODEL = "fake-model";
const sse = (res, chunks) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 0, model: MODEL, ...c })}\n\n`);
  res.end("data: [DONE]\n\n");
};

createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    const tools = (body.tools ?? []).map((t) => t.function?.name ?? t.name);
    console.log(JSON.stringify({ method: req.method, url: req.url, stream: body.stream, tools, last: body.messages?.at(-1)?.role }));
    if (req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model", owned_by: "test" }] }));
    }
    if (!req.url.endsWith("/chat/completions")) { res.writeHead(404); return res.end(); }
    const publish = tools.find((n) => n?.endsWith("inbox_publish"));
    const msgs = body.messages ?? [];
    const toolDone = msgs.some((m) => m.role === "tool");
    let message;
    if (publish && !toolDone) {
      const args = JSON.stringify({ dedupe_key: "fresh-install:check", kind: "report", title: "Fresh install works", summary: "Published by the agent through Dayline's tools." });
      message = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: publish, arguments: args } }] };
    } else {
      message = { role: "assistant", content: toolDone ? "FRESH-INSTALL-OK" : `FRESH-INSTALL-NO-TOOL tools=${tools.join(",")}` };
    }
    const finish = message.tool_calls ? "tool_calls" : "stop";
    if (body.stream) {
      const delta = message.tool_calls
        ? { role: "assistant", tool_calls: message.tool_calls.map((t, index) => ({ index, ...t })) }
        : { role: "assistant", content: message.content };
      return sse(res, [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
        { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ]);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "fake", object: "chat.completion", created: 0, model: MODEL, choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
}).listen(8080, () => console.log("fake model on :8080"));
