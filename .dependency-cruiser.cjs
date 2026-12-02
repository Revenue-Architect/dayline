// Import boundaries (spec docs/plans/2026-11-29-architecture-entropy-reduction.md §5.1).
// `pnpm check` runs this (`pnpm boundaries`): any violation fails.

const S = "^apps/server/src/";
const W = "^apps/web/src/";

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "No import cycles, type-only imports included.",
      from: {},
      to: { circular: true },
    },

    // ---- contracts: imports nothing of ours
    {
      name: "contracts-imports-nothing",
      severity: "error",
      comment: "@dayline/contracts imports no other workspace code.",
      from: { path: "^packages/contracts/src/" },
      to: { path: "^(apps/|packages/(?!contracts/))" },
    },

    // ---- server: contracts <- core <- modules/runtime <- http/mcp <- main.ts, modules/index.ts
    {
      name: "server-core-down-only",
      severity: "error",
      comment: "core/ imports only contracts and other core/ code, never modules/, runtime/, http/, mcp/ or a composition root.",
      from: { path: `${S}core/` },
      to: { path: `${S}(modules|runtime|http|mcp)/|${S}main\\.ts$` },
    },
    {
      name: "server-module-isolated",
      severity: "error",
      comment: "A module imports no other module (except the Inbox service) and nothing from runtime/, http/, mcp/ or a composition root.",
      from: { path: `${S}modules/([^/]+)/` },
      to: {
        path: `${S}(modules|runtime|http|mcp)/|${S}main\\.ts$`,
        pathNot: [`${S}modules/$1/`, `${S}modules/inbox/service\\.ts$`],
      },
    },
    {
      name: "server-runtime-isolated",
      severity: "error",
      comment: "runtime/ sits beside modules/: it imports no module and nothing from http/, mcp/ or a composition root.",
      from: { path: `${S}runtime/` },
      to: { path: `${S}(modules|http|mcp)/|${S}main\\.ts$` },
    },
    {
      name: "server-transport-not-roots",
      severity: "error",
      comment: "http/ and mcp/ do not import the composition roots.",
      from: { path: `${S}(http|mcp)/` },
      to: { path: `${S}main\\.ts$|${S}modules/index\\.ts$` },
    },

    // ---- web: lib <- components, genui <- screens <- main.tsx
    {
      name: "web-lib-bottom",
      severity: "error",
      comment: "lib/ imports no components, generated UI, screens or main.tsx.",
      from: { path: `${W}lib/` },
      to: { path: `${W}(components|genui|screens)/|${W}main\\.tsx$` },
    },
    {
      name: "web-components-below-screens",
      severity: "error",
      comment: "components/ and genui/ import no screen and not main.tsx.",
      from: { path: `${W}(components|genui)/` },
      to: { path: `${W}screens/|${W}main\\.tsx$` },
    },
    {
      name: "web-only-main-imports-screens",
      severity: "error",
      comment: "Only main.tsx imports from screens/ (a screen does not import another screen).",
      from: { pathNot: `${W}main\\.tsx$` },
      to: { path: `${W}screens/` },
    },
  ],

  options: {
    // Count `import type` edges: the contracts cycles close through them.
    tsPreCompilationDeps: true,
    // packages/ui imports itself as "@dayline/ui/*" through its tsconfig paths; that tsconfig only adds
    // this one mapping to tsconfig.base.json, which every workspace extends.
    tsConfig: { fileName: "packages/ui/tsconfig.json" },
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)(node_modules|dist|test-results|playwright-report)/|/vendor/morphlet/kaizenos-reference/" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      mainFields: ["module", "main", "types", "typings"],
      extensions: [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".jsx", ".json", ".d.ts"],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
};
