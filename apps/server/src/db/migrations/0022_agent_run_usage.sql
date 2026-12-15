-- Per-run token usage reported by the runtime when a background turn ends.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table agent_runs
  add column usage jsonb;
