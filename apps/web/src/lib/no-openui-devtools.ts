/**
 * Imported first by main.tsx. In development, @openuidev/react-lang auto-mounts OpenUI's devtools, which
 * loads a script from cdn.jsdelivr.net into the page. That is remote code Dayline never runs, and its
 * document key handler swallows Escape for the whole app (found in the visual pass, 2026-11-28).
 * react-lang skips the mount when this flag is already set. Production builds never include it.
 */
(globalThis as Record<symbol, unknown>)[Symbol.for("openui.devtools.autoMount")] = true;
export {};
