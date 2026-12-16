import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractUsageFromPayload,
  parseRecorderArgs,
  resolveUpstreamUrl,
  startModelRecorder,
  type ModelRecorderOptions,
  type RecordedModelCall,
  type RecordedUsage,
  type RunningModelRecorder,
} from "../scripts/model-recorder.js";

const SYNTHETIC_BEARER = "Bearer sk-synthetic-secret-never-logged-98765";

describe("model-recorder pass-through usage proxy", () => {
  let dir: string;
  let logPath: string;
  let upstream: Server;
  let upstreamPort: number;
  let recorder: RunningModelRecorder;
  const seenUpstream: { method: string; url: string; auth?: string; custom?: string; body: string }[] = [];
  let releaseSecondSseChunk: (() => void) | null = null;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "dayline-model-recorder-"));
    logPath = join(dir, "recorded.jsonl");

    upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = Buffer.concat(chunks).toString("utf8");
      seenUpstream.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        auth: req.headers.authorization,
        custom: String(req.headers["x-trace-test"] ?? ""),
        body,
      });

      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json", "x-upstream-id": "models-1" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "synthetic-gpt" }] }));
        return;
      }

      if (req.url === "/v1/chat/completions") {
        const parsed = JSON.parse(body || "{}") as { stream?: boolean; omitUsage?: boolean };
        if (!parsed.stream) {
          res.writeHead(200, { "content-type": "application/json", "x-request-id": "req-chat-nonstream" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-1",
              model: "synthetic-chat-v1",
              choices: [{ index: 0, message: { role: "assistant", content: "Hello world" }, finish_reason: "stop" }],
              ...(parsed.omitUsage
                ? {}
                : {
                    usage: {
                      prompt_tokens: 1000,
                      prompt_tokens_details: { cached_tokens: 400 },
                      completion_tokens: 150,
                      total_tokens: 1150,
                    },
                  }),
            }),
          );
          return;
        }

        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "req-chat-stream" });
        res.flushHeaders();
        res.write(
          'data: {"id":"chatcmpl-s1","model":"synthetic-chat-v1","choices":[{"index":0,"delta":{"content":"Part 1"}}],"usage":null}\n\n',
        );
        if (!parsed.omitUsage) {
          await new Promise<void>((r) => {
            releaseSecondSseChunk = r;
          });
          // Split the final usage line across two TCP writes to verify line reassembly.
          const finalFrame =
            'data: {"id":"chatcmpl-s1","model":"synthetic-chat-v1","choices":[],"usage":{"prompt_tokens":500,"prompt_tokens_details":{"cached_tokens":120},"completion_tokens":75}}\n\ndata: [DONE]\n\n';
          res.write(finalFrame.slice(0, 55));
          res.write(finalFrame.slice(55));
        } else {
          res.write("data: [DONE]\n\n");
        }
        res.end();
        return;
      }

      if (req.url === "/v1/responses") {
        const parsed = JSON.parse(body || "{}") as { stream?: boolean };
        if (!parsed.stream) {
          res.writeHead(200, { "content-type": "application/json", "x-request-id": "req-resp-nonstream" });
          res.end(
            JSON.stringify({
              id: "resp_1",
              object: "response",
              model: "synthetic-responses-v1",
              output: [],
              usage: {
                input_tokens: 800,
                input_tokens_details: { cached_tokens: 300 },
                output_tokens: 90,
                total_tokens: 890,
              },
            }),
          );
          return;
        }

        res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "req-resp-stream" });
        res.flushHeaders();
        res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_s1","model":"synthetic-responses-v1"}}\n\n');
        res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"OK"}\n\n');
        res.write(
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_s1","model":"synthetic-responses-v1","usage":{"input_tokens":640,"input_tokens_details":{"cached_tokens":240},"output_tokens":60}}}\n\n',
        );
        res.end();
        return;
      }

      res.writeHead(429, { "content-type": "application/json", "retry-after": "5" });
      res.end(JSON.stringify({ error: { message: "Rate limit" } }));
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    upstreamPort = (upstream.address() as { port: number }).port;

    const opts: ModelRecorderOptions = {
      upstream: `http://127.0.0.1:${upstreamPort}/v1`,
      port: 0,
      logPath,
    };
    recorder = await startModelRecorder(opts);
  });

  afterAll(async () => {
    await recorder?.close();
    await new Promise<void>((r) => upstream?.close(() => r()));
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("resolves /v1-prefixed and relative paths cleanly and validates CLI flags", () => {
    expect(resolveUpstreamUrl("https://api.example.test/v1", "/v1/chat/completions").href).toBe(
      "https://api.example.test/v1/chat/completions",
    );
    expect(resolveUpstreamUrl("https://api.example.test/v1/", "/responses?beta=1").href).toBe(
      "https://api.example.test/v1/responses?beta=1",
    );
    expect(
      parseRecorderArgs(["--upstream", "https://api.example.test/v1", "--port", "4455", "--log", "out.jsonl"]),
    ).toEqual({
      upstream: "https://api.example.test/v1",
      port: 4455,
      logPath: "out.jsonl",
    });
    const directUsage: RecordedUsage | null = extractUsageFromPayload({
      model: "m1",
      usage: { prompt_tokens: 200, completion_tokens: 50 },
    }).usage;
    expect(directUsage).toEqual({ inputTokens: 200, cachedInputTokens: 0, outputTokens: 50 });
  });

  it("passes through status, headers, bodies, and live SSE streams while recording chat + responses usage without logging secrets", async () => {
    const base = `http://127.0.0.1:${recorder.port}`;
    const headers = {
      authorization: SYNTHETIC_BEARER,
      "content-type": "application/json",
      "x-trace-test": "passthrough-ok",
    };

    // 1. Non-streaming Chat Completions
    const chatRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "synthetic-chat-v1", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.headers.get("x-request-id")).toBe("req-chat-nonstream");
    const chatJson = (await chatRes.json()) as { choices: { message: { content: string } }[] };
    expect(chatJson.choices[0]!.message.content).toBe("Hello world");

    // 2. Streaming Chat Completions — assert chunk 1 arrives while stream is still open!
    const chatStreamRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "synthetic-chat-v1", stream: true }),
    });
    expect(chatStreamRes.status).toBe(200);
    expect(chatStreamRes.headers.get("x-request-id")).toBe("req-chat-stream");
    const reader = chatStreamRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain('"Part 1"');
    releaseSecondSseChunk?.();
    let rest = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toContain("data: [DONE]");

    // 3. Non-streaming Responses API (via relative path without /v1 prefix against recorder.url)
    const respRes = await fetch(`${recorder.url}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "synthetic-responses-v1", input: "check" }),
    });
    expect(respRes.status).toBe(200);
    expect(respRes.headers.get("x-request-id")).toBe("req-resp-nonstream");
    await respRes.json();

    // 4. Streaming Responses API
    const respStreamRes = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "synthetic-responses-v1", stream: true, input: "check" }),
    });
    expect(respStreamRes.status).toBe(200);
    expect(respStreamRes.headers.get("x-request-id")).toBe("req-resp-stream");
    const respSseText = await respStreamRes.text();
    expect(respSseText).toContain("event: response.completed");

    // 5. Missing usage cases: GET /v1/models, streaming chat without usage, and 429 error status pass-through
    const modelsRes = await fetch(`${base}/v1/models`, { headers: { authorization: SYNTHETIC_BEARER } });
    expect(modelsRes.status).toBe(200);
    expect(modelsRes.headers.get("x-upstream-id")).toBe("models-1");
    await modelsRes.json();

    const noUsageStream = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "synthetic-chat-v1", stream: true, omitUsage: true }),
    });
    await noUsageStream.text();

    const errRes = await fetch(`${base}/v1/unknown`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "synthetic-chat-v1" }),
    });
    expect(errRes.status).toBe(429);
    expect(errRes.headers.get("retry-after")).toBe("5");
    await errRes.json();

    // Verify upstream received Authorization and custom headers intact on every request.
    expect(seenUpstream).toHaveLength(7);
    for (const s of seenUpstream) {
      expect(s.auth).toBe(SYNTHETIC_BEARER);
    }
    expect(seenUpstream[0]!.custom).toBe("passthrough-ok");

    // Close recorder to flush log writes, then verify JSONL contents and zero credential leakage.
    await recorder.close();
    const rawLog = await readFile(logPath, "utf8");
    expect(rawLog).not.toContain("sk-synthetic-secret");
    expect(rawLog).not.toContain(SYNTHETIC_BEARER);
    expect(rawLog).not.toContain("passthrough-ok");

    const entries = rawLog
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as RecordedModelCall);
    expect(entries).toHaveLength(7);

    // 1. Chat non-stream: prompt 1000 (cached 400 -> uncached 600), completion 150
    expect(entries[0]).toMatchObject({
      method: "POST",
      path: "/v1/chat/completions",
      model: "synthetic-chat-v1",
      status: 200,
      stream: false,
      usage: { inputTokens: 600, cachedInputTokens: 400, outputTokens: 150 },
    });

    // 2. Chat stream: prompt 500 (cached 120 -> uncached 380), completion 75
    expect(entries[1]).toMatchObject({
      method: "POST",
      path: "/v1/chat/completions",
      model: "synthetic-chat-v1",
      status: 200,
      stream: true,
      usage: { inputTokens: 380, cachedInputTokens: 120, outputTokens: 75 },
    });

    // 3. Responses non-stream: input 800 (cached 300 -> uncached 500), output 90
    expect(entries[2]).toMatchObject({
      method: "POST",
      path: "/v1/responses",
      model: "synthetic-responses-v1",
      status: 200,
      stream: false,
      usage: { inputTokens: 500, cachedInputTokens: 300, outputTokens: 90 },
    });

    // 4. Responses stream: input 640 (cached 240 -> uncached 400), output 60
    expect(entries[3]).toMatchObject({
      method: "POST",
      path: "/v1/responses",
      model: "synthetic-responses-v1",
      status: 200,
      stream: true,
      usage: { inputTokens: 400, cachedInputTokens: 240, outputTokens: 60 },
    });

    // 5–7. Missing usage -> null, never guessed
    expect(entries[4]).toMatchObject({ method: "GET", path: "/v1/models", model: null, status: 200, stream: false, usage: null });
    expect(entries[5]).toMatchObject({ method: "POST", path: "/v1/chat/completions", status: 200, stream: true, usage: null });
    expect(entries[6]).toMatchObject({ method: "POST", path: "/v1/unknown", status: 429, stream: false, usage: null });
  });
});
