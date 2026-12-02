import { useEffect, useRef, useState } from "react";
import { currentTheme, onThemeChange } from "../lib/theme";
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { useGenUIHost } from "./host";

/**
 * Dayline as an MCP Apps host (ADR-042): a widget from an MCP server the person added, in a sandboxed
 * iframe. Its page comes from a one-time frame address with a CSP built from what it declares; scripts
 * only, an opaque origin (no Dayline cookies, no access to this page). It talks only through the MCP Apps
 * bridge: its tool calls go to that same server and links open in a new tab. It can't message the agent.
 */
export function McpAppView({ server, tool, args }: { server: string; tool: string; args: Record<string, unknown> }) {
  const host = useGenUIHost();
  const frame = useRef<HTMLIFrameElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [height, setHeight] = useState(320);
  const [error, setError] = useState<string | null>(null);
  const argsKey = JSON.stringify(args);
  const pending = useRef<{ result: Promise<unknown>; args: Record<string, unknown> } | null>(null);
  // The host's identity changes as the app loads (module list): the widget must not run its tool again for that.
  const hostRef = useRef(host);
  hostRef.current = host;

  // Find the tool's widget and a frame address for its page, then run the tool, once per server, tool and args.
  useEffect(() => {
    const apps = hostRef.current.mcpApps;
    if (!apps) { setError("This widget shows inside Dayline."); return; }
    if (hostRef.current.moduleOff?.("apps")) { setError("Unavailable: MCP Apps are turned off in Settings."); return; }
    let cancelled = false;
    setSrc(null); setError(null);
    (async () => {
      const found = (await apps.tools(server)).find((t) => t.name === tool);
      if (!found) throw new Error(`${server} has no widget tool named ${tool}`);
      const f = await apps.frame(server, found.resourceUri);
      if (cancelled) return;
      const a = JSON.parse(argsKey) as Record<string, unknown>;
      pending.current = { result: apps.call(server, tool, a), args: a };
      setSrc(f.src);
    })().catch((e: Error) => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [server, tool, argsKey]);

  // Once the frame exists, speak the bridge with it.
  useEffect(() => {
    const host = hostRef.current;
    const apps = host.mcpApps;
    const win = frame.current?.contentWindow;
    if (!src || !apps || !win) return;
    // The widget is told the theme on connect and whenever it changes (MCP Apps host context; dark mode plan D6).
    const bridge = new AppBridge(null, { name: "Dayline", version: "0.1.0" }, { openLinks: {}, serverTools: {}, logging: {} }, { hostContext: { theme: currentTheme() } });
    const offTheme = onThemeChange(() => bridge.setHostContext({ theme: currentTheme() }));
    bridge.oncalltool = async (p) => (await apps.call(server, p.name, (p.arguments ?? {}) as Record<string, unknown>)) as never;
    bridge.onopenlink = async (p) => { host.openUrl(p.url); return {}; };
    // No onmessage: a widget can't send your agent a message by itself (Gemini QA M3e, major 1).
    bridge.onsizechange = (p) => { if (typeof p.height === "number") setHeight(Math.min(Math.max(p.height, 80), 1200)); };
    bridge.oninitialized = () => {
      const run = pending.current;
      if (!run) return;
      void bridge.sendToolInput({ arguments: run.args });
      run.result.then((r) => bridge.sendToolResult(r as never), (e: Error) => bridge.sendToolResult({ content: [{ type: "text", text: e.message }], isError: true }));
    };
    void bridge.connect(new PostMessageTransport(win, win));
    return () => { offTheme(); void bridge.close(); };
  }, [src, server]);

  if (error) return <p role="alert" className="m-0 text-sm text-danger-ink">{error}</p>;
  if (!src) return <div className="h-20 animate-pulse rounded-control bg-panel-sunk motion-reduce:animate-none" aria-busy="true" aria-label={`Loading ${server}`} />;
  return (
    <iframe
      ref={frame}
      src={src}
      title={`${server}: ${tool}`}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="w-full rounded-control border border-line bg-card"
      style={{ height }}
    />
  );
}
