-- Notifications derive from Inbox cards (ADR-034): what was pushed for a card, by reason, so each
-- reason is sent at most once and the sweep retries only what failed. Example: {"due_soon": "2026-…"}.
alter table cards add column notified jsonb not null default '{}';
