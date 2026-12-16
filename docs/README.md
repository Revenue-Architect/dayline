# Dayline design docs

1. `02-architecture.md`: system structure, flows, security and reliability.
2. `03-adr-log.md`: every architecture decision record. Start with ADR-002 (licence), ADR-058 (first-run setup) and ADR-059 (the 0.1 preview).
3. `04-backend-spec.md`: data model, REST/SSE API, MCP tools, the runtime adapter contract, and the Talon and Hermes adapters.
4. `04a-adapter-mapping-talon-hermes.md`: a source-level map of the runtime endpoints (read its errata first).
5. `08-ui-system.md`: UI primitives, the design system `@dayline/ui` and design-engineering rules.
6. `ops/`: backups, connecting Google Calendar, [webhooks](ops/webhooks.md), the [proactive cost baseline](ops/proactive-baseline.md) and the [Talon goals probe](ops/talon-goals-probe.md).
7. [Proactive work and low-cost checks](09-proactive-work.md) (implemented in part). What Dayline watches, when Talon works, and how to test follow-through and cost.

Requirement ids such as FR-IN-5, milestone names such as M3d, and paths under `docs/plans/`, `docs/reviews/` and `research/` refer to working notes that are not published.
