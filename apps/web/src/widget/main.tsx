import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import type { Card, View } from "@dayline/contracts";
import "@dayline/ui/styles.css";
import "../markdown.css";
import "./widget.css";
import { GenUIView } from "../genui/Render";
import { MarkdownText } from "../genui/Body";
import type { GenUIHost } from "../genui/host";

/**
 * Dayline as an MCP Apps server (ADR-042): this page is the `ui://dayline/record` widget that Claude,
 * ChatGPT or Hermes Desktop show for `inbox_get` and `views_get`. It renders the tool result with
 * Dayline's own renderer. It has no Dayline sign-in: every read or change goes back through the host
 * as a tool call, with the grants of the token that client connected with.
 */
declare global { interface Window { __DAYLINE__?: { origin: string; ops: { name: string; effect: "read" | "write" }[] } } }
const boot = window.__DAYLINE__ ?? { origin: "", ops: [] };

type Shown = { kind: "wait" } | { kind: "card"; card: Card } | { kind: "view"; view: View } | { kind: "error"; message: string };

const app = new App({ name: "Dayline", version: "0.1.0" });

function text(r: { content?: { type: string; text?: string }[] }) { return r.content?.find((c) => c.type === "text")?.text ?? ""; }

function Widget() {
  const [shown, setShown] = useState<Shown>({ kind: "wait" });
  const [empty, setEmpty] = useState(false);
  // The host's theme (MCP Apps host context): light unless it says dark, and live when it changes (plan D6).
  const [mode, setMode] = useState<"light" | "dark">("light");
  useEffect(() => { document.documentElement.dataset.theme = mode; }, [mode]);
  useEffect(() => {
    app.onhostcontextchanged = (ctx) => { if (ctx.theme === "light" || ctx.theme === "dark") setMode(ctx.theme); };
    app.ontoolresult = (r) => {
      setEmpty(false);
      // inbox_get returns the card itself; views_get returns {view} (Gemini QA M3e, blocker 2).
      let sc = r.structuredContent as (Partial<Card> & { card?: Card; view?: View }) | undefined;
      if (!sc) { try { sc = JSON.parse(text(r)); } catch { sc = undefined; } }
      if (r.isError) setShown({ kind: "error", message: text(r) || "Dayline couldn't do that." });
      else if (sc?.view) setShown({ kind: "view", view: sc.view });
      else if (sc?.card) setShown({ kind: "card", card: sc.card });
      else if (sc && "id" in sc && "kind" in sc && "title" in sc) setShown({ kind: "card", card: sc as Card });
      else setShown({ kind: "error", message: "Dayline sent something this view can't show." });
    };
    void app.connect().then(() => {
      const t = app.getHostContext()?.theme;
      if (t === "light" || t === "dark") setMode(t);
      app.setupSizeChangedNotifications();
    });
  }, []);
  const host = useMemo<GenUIHost>(() => ({
    run: async (op, input) => {
      const r = await app.callServerTool({ name: op, arguments: input });
      if (r.isError) throw new Error(text(r) || `${op} failed`);
      return r.structuredContent;
    },
    ops: async () => boot.ops,
    ask: async (q) => { await app.sendMessage({ role: "user", content: [{ type: "text", text: q }] }); },
    openUrl: (url) => { try { const u = new URL(url); if (u.protocol === "https:") void app.openLink({ url: u.href }); } catch { /* not a link */ } },
    openRecord: (path) => { if (boot.origin) void app.openLink({ url: boot.origin + path }); },
  }), []);
  const program = (src: string) => (empty ? <pre className="m-0 whitespace-pre-wrap text-xs">{src}</pre> : <GenUIView program={src} streaming={false} onEmpty={setEmpty} host={host} mode={mode} />);
  return (
    <main className="dl-widget">
      {shown.kind === "wait" && <p className="text-sm text-ink-faint">Loading from Dayline…</p>}
      {shown.kind === "error" && <p role="alert" className="text-sm text-danger-ink">{shown.message}</p>}
      {shown.kind === "view" && (<><h2 className="dl-widget-title">{shown.view.title}</h2>{program(shown.view.program)}</>)}
      {shown.kind === "card" && (
        <>
          <h2 className="dl-widget-title">{shown.card.title}</h2>
          {shown.card.summary && <p className="text-ink-muted">{shown.card.summary}</p>}
          {shown.card.body?.content && (shown.card.body.format === "openui" ? program(shown.card.body.content) : <MarkdownText text={shown.card.body.content} />)}
          {boot.origin && <button type="button" className="dl-widget-open" onClick={() => void app.openLink({ url: `${boot.origin}/inbox?view=all&card=${encodeURIComponent(shown.card.id)}` })}>Open in Dayline</button>}
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Widget /></StrictMode>);
