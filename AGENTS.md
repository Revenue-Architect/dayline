# Dayline: instructions for coding agents working in this repo

Dayline is an open-source, self-hosted AI workspace: Today plus an actionable Agent Inbox, where the agent's background work arrives as cards (approve, edit, snooze, dismiss), alongside chat with an agent runtime (Talon).

Read `docs/README.md` first. Before touching UI, read `docs/08-ui-system.md` and `packages/ui/README.md`: reusable UI lives in the design system `@dayline/ui`.

## Commands (from the repo root)

- **Install:** `pnpm install` (pnpm 12, Node 24).
- **Check:** `pnpm check` (typechecks, the UI contrast check, import boundaries with dependency-cruiser, unused code with knip). CI runs the same scripts.
- **Test:** `pnpm test` (the MCP stdio shim test and the server tests on an embedded PostgreSQL 17; no Docker).
- **UI tests:** `pnpm test:ui` (Playwright; reuses a dev server on 5173).
- **Build:** `pnpm --filter @dayline/web build`.
- **Run the server:** `cd apps/server && npx tsx --env-file=../../.env src/main.ts` (listens on :4400). With `DAYLINE_EMBEDDED_PG=1` and no `DATABASE_URL`, PostgreSQL runs in-process in `.dayline-data/`. On a fresh install the log prints the setup code.
- **Run the web app:** `cd apps/web && npx vite --host 127.0.0.1 --port 5173 --strictPort` (proxies `/api` and `/mcp` to :4400). The UI gallery is at `/ui.html`.
- **CLI** (`apps/server/src/cli/`): `connect-talon.ts <TALON_HOME>` wires Talon to Dayline's MCP; `reset-password.ts` prints a new owner password.
- **Dev scripts** (`apps/server/scripts/`): `seed-demo.ts` publishes synthetic cards through `/mcp`.

## Rules

- Outward actions (send, write, delete, pay) go through approval cards (ADR-009, ADR-019). Don't add blocking gates otherwise.
- No speculative guards, limits or features without a stated requirement or a reproducible failure.
- Test with synthetic data and test keys, never real accounts.
- Docs are the contract: follow the ADRs in `docs/03-adr-log.md`, and add an ADR for a change of direction.
- Commits are signed off (`git commit -s`, DCO; see CONTRIBUTING.md).
