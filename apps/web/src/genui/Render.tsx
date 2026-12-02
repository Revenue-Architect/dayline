import { useMemo, useRef, useState } from "react";
import { useTheme, type Theme } from "../lib/theme";
import { useRouter } from "@tanstack/react-router";
import { MANIFESTS } from "@dayline/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Renderer, type ParseResult } from "@openuidev/react-lang";
import { ThemeProvider, createTheme } from "@openuidev/react-ui";
import "@openuidev/react-ui/layered/styles/index.css";
import chartPalette from "@dayline/ui/chart-palette.json";
import "./genui.css";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { askAgent } from "../lib/ask";
import { newKey } from "../lib/key";
import { library } from "./library";
import { GenUIHostCtx, MutationNamesCtx, type GenUIHost } from "./host";
import { useModules } from "../lib/modules";

/**
 * The generated-UI renderer, in its own lazy chunk (OpenUI's library is large): OpenUI's components themed
 * with Dayline's tokens, live data through Dayline operations, and the two built-in actions (ADR-031, 042).
 *
 * Data: `Query` runs by itself, so it may only read; `Mutation` runs on a click and may change Dayline. Chat
 * blocks are not checked by the server, so the browser holds the same line: a write is run only when the
 * program names it in a Mutation and never in a Query.
 */
// Most values are Dayline tokens, so they follow the theme; the rest differ per mode (dark mode plan D6).
const base = {
  background: "var(--dl-panel)",
  foreground: "var(--dl-card)",
  popoverBackground: "var(--dl-card)",
  sunkLight: "var(--dl-panel)",
  sunk: "var(--dl-panel-sunk)",
  textNeutralPrimary: "var(--dl-ink)",
  textNeutralSecondary: "var(--dl-ink-muted)",
  textNeutralTertiary: "var(--dl-ink-faint)",
  textNeutralLink: "var(--dl-accent-strong)",
  textBrand: "var(--dl-accent-strong)",
  interactiveAccentDefault: "var(--dl-primary-fill)",
  interactiveAccentHover: "var(--dl-primary-fill-hover)",
  interactiveAccentPressed: "var(--dl-primary-fill-hover)",
  borderDefault: "var(--dl-line)",
  borderInteractive: "var(--dl-field-line)",
  borderInteractiveEmphasis: "var(--dl-ink)",
  borderInteractiveSelected: "var(--dl-ink)",
  dangerBackground: "var(--dl-danger-wash)",
  textDangerPrimary: "var(--dl-danger-ink)",
  alertBackground: "var(--dl-warn-wash)",
  textAlertPrimary: "var(--dl-warn)",
  textSuccessPrimary: "var(--dl-ok)",
  fontBody: "var(--dl-font)",
  fontHeading: "var(--dl-font)",
  fontLabel: "var(--dl-font)",
  fontNumbers: "var(--dl-font)",
  radiusS: "8px",
  radiusM: "var(--dl-radius-control)",
  radiusL: "var(--dl-radius-card)",
  radiusXl: "var(--dl-radius-card)",
  // OpenUI takes series colours from the middle outward: one series is ink, two are vermilion and warm grey,
  // three add ink between them; further hues stay apart from these and from each other.
} as const;
// The series colours live in @dayline/ui's chart-palette.json, which the contrast check also reads.
const lightTheme = createTheme({ ...base, textAccentPrimary: "#ffffff", defaultChartPalette: chartPalette.light });
// Dark series, each at least 5.16:1 on the dark sunk surface (Codex). OpenUI takes the middle colour for one series,
// so a single series is the vermilion, never a near-white glare (Haiku QA Vera; founder: keep the red in Dark); two
// are a soft grey and blue, three put the vermilion between them.
const darkTheme = createTheme({ ...base, textAccentPrimary: "var(--dl-primary-foreground)", defaultChartPalette: chartPalette.dark });

const literal = (n: { k: string; v?: unknown } | null) => (n && n.k === "Str" ? String(n.v) : null);

/** The renderer itself, with whatever host it is shown in (the app, or an MCP Apps widget). */
export function GenUIView({ program, streaming, onEmpty, host, mode }: { program: string; streaming: boolean; onEmpty: (empty: boolean) => void; host: GenUIHost; mode?: Theme }) {
  // The app's theme, unless the host says otherwise (an MCP Apps widget follows its host's theme).
  const appTheme = useTheme().theme;
  // The tool names this program uses in Query() and in Mutation(), from its latest parse.
  // A name built at run time (Query("tasks_" + x)) can't be checked, so a program with one runs no writes at all
  // (Gemini QA M3e, blocker 1: it slipped past the Query/Mutation sets).
  const named = useRef({ queries: new Set<string>(), mutations: new Set<string>(), dynamic: false });
  const [mutationNames, setMutationNames] = useState<Map<string, string>>(() => new Map());
  const onParse = (r: ParseResult | null) => {
    onEmpty(!r?.root);
    const qs = (r?.queryStatements ?? []).map((q) => literal(q.toolAST as never));
    const ms = (r?.mutationStatements ?? []).map((m) => literal(m.toolAST as never));
    named.current = {
      queries: new Set(qs.filter((n): n is string => !!n)),
      mutations: new Set(ms.filter((n): n is string => !!n)),
      dynamic: [...qs, ...ms].some((n) => !n),
    };
    const byStatement = new Map<string, string>();
    (r?.mutationStatements ?? []).forEach((m, i) => { const n = ms[i]; if (n) byStatement.set(m.statementId, n); });
    setMutationNames((prev) => (prev.size === byStatement.size && [...byStatement].every(([k, v]) => prev.get(k) === v) ? prev : byStatement));
  };
  // A query that couldn't load or a form that couldn't save is said on screen, not only in the console.
  const [failed, setFailed] = useState<string | null>(null);
  const tools = useMemo(() => ({
    callTool: async ({ name, arguments: args = {} }: { name: string; arguments?: Record<string, unknown> }) => {
      const op = (await host.ops()).find((o) => o.name === name);
      if (!op) throw new Error(`${name} is not a Dayline operation you can run`);
      if (op.effect !== "read" && (named.current.dynamic || !named.current.mutations.has(name) || named.current.queries.has(name)))
        throw new Error(`${name} changes data, so it runs only from a button (Mutation with @Run)`);
      const result = await host.run(name, op.effect === "read" ? args : { ...args, idempotency_key: newKey() });
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    },
  }), [host]);
  return (
    <GenUIHostCtx.Provider value={host}><MutationNamesCtx.Provider value={mutationNames}>
      <div className="dl-genui">
        <ThemeProvider mode={mode ?? appTheme} lightTheme={lightTheme} darkTheme={darkTheme} cssSelector=".dl-genui">
          <Renderer
            response={program}
            library={library}
            isStreaming={streaming}
            toolProvider={tools}
            onParseResult={onParse}
            onError={(errors) => {
              const run = errors.find((e) => e.source === "query" || e.source === "mutation");
              setFailed(run ? run.message : null);
            }}
            onAction={(e) => {
              if (e.type === "continue_conversation" && e.humanFriendlyMessage) void host.ask(e.humanFriendlyMessage).catch((err: Error) => setFailed(`Not sent to your agent: ${err.message}`));
              if (e.type === "open_url") host.openUrl(String(e.params?.url ?? ""));
            }}
          />
        </ThemeProvider>
        {failed && <p role="alert" className="mt-2 text-[12.5px] text-danger-ink">{failed}</p>}
      </div>
    </MutationNamesCtx.Provider></GenUIHostCtx.Provider>
  );
}

/** https only, in a new tab. */
const openHttps = (url: string) => {
  try { const u = new URL(url); if (u.protocol === "https:") window.open(u.href, "_blank", "noopener,noreferrer"); } catch { /* not a link */ }
};

/** In the app: Dayline's API as the signed-in person. */
export default function GenUIRender({ program, streaming, onEmpty }: { program: string; streaming: boolean; onEmpty: (empty: boolean) => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const router = useRouter();
  const { on, loading } = useModules();
  const host = useMemo<GenUIHost>(() => {
    const ops = async () => (await qc.fetchQuery({ queryKey: ["ops", ws.id], queryFn: () => api.ops(ws.id), staleTime: 5 * 60_000 })).operations;
    return {
      // Every run (Query, Mutation, ActionButton) stays inside what generated UI may run: never Approve or a draft edit (ADR-031).
      run: async (op, input) => {
        if (!(await ops()).some((o) => o.name === op)) throw new Error(`${op} is not a Dayline operation you can run here`);
        return api.opByName(ws.id, op, input);
      },
      ops,
      ask: askAgent,
      openUrl: openHttps,
      openRecord: (path) => router.history.push(path),
      mcpApps: {
        tools: async (server) => (await api.mcpAppTools(ws.id, server)).tools,
        call: (server, name, args) => api.mcpAppCall(ws.id, server, name, args),
        frame: (server, uri) => api.mcpAppFrame(ws.id, server, uri),
      },
      moduleOff: (mod) => (!loading && !on(mod) ? MANIFESTS.find((m) => m.id === mod)?.title ?? mod : null),
    };
  }, [ws.id, qc, router, on, loading]);
  return <GenUIView program={program} streaming={streaming} onEmpty={onEmpty} host={host} />;
}
