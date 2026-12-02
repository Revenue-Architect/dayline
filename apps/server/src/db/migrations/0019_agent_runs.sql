-- Runs Dayline starts for a person's changes (ADR-060): which records each is for, how it ended, and what the agent
-- linked to each record while it ran. A task's state (waiting, working, paused, stopped, done) is read from these.
create table agent_runs (
  workspace_id text not null references workspaces on delete cascade,
  id text not null,
  refs text[] not null,
  status text check (status in ('ok', 'error', 'interrupted', 'unknown')),
  made jsonb not null default '{}',
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  primary key (workspace_id, id)
);
create index agent_runs_refs on agent_runs using gin (refs);

-- Tasks the agent already had were started before runs were kept: one closed run each, so none starts again by itself,
-- nor when a finished or deleted one is opened again.
insert into agent_runs (workspace_id, id, refs, status, ended_at)
  select workspace_id, 'run_before_' || id, array['tasks:task:' || id], 'unknown', now()
    from tasks where assignee = 'agent';

-- A handover always starts the agent, so Tasks has no such setting any more.
update workspace_modules set config = config - 'wake' where module_id = 'tasks';
