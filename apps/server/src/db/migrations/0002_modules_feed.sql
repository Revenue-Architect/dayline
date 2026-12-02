-- M3b architecture proof (ADR-015 revised, ADR-026, ADR-027): modules, the change feed, Tasks, Notes.

-- The action log is the change feed. `seq` orders it; `xid` lets a reader hold back rows from
-- transactions that might still be committing behind a later one (read only rows whose transaction
-- is older than the reader's snapshot xmin, so a lower seq can never appear after a higher one was read).
alter table actions add column seq bigint generated always as identity;
alter table actions add column xid xid8 not null default pg_current_xact_id();
create unique index actions_seq on actions (seq);
create index actions_feed on actions (workspace_id, seq);

-- Agent tokens: an optional per-module grant list (null = the default for the token type) and where
-- this token has read the feed up to.
alter table mcp_tokens add column grants text[];
alter table mcp_tokens add column feed_cursor bigint not null default 0;

-- Tasks: the one shared action item (ADR-029). A commitment is a task linked to its source.
create table tasks (workspace_id text not null references workspaces on delete cascade, id text not null,
  title text not null, notes text, due_at timestamptz,
  status text not null default 'open' check (status in ('open','done')), completed_at timestamptz,
  version int not null default 1, created_by text not null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key (workspace_id, id));
create index tasks_open on tasks (workspace_id, status, due_at);

-- Notes: Markdown with a generated full-text column for federated search (ADR-030).
create table notes (workspace_id text not null references workspaces on delete cascade, id text not null,
  title text not null, body text not null default '',
  version int not null default 1, created_by text not null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  search tsvector generated always as (to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(body,''))) stored,
  primary key (workspace_id, id));
create index notes_search on notes using gin (search);
create index notes_recent on notes (workspace_id, updated_at desc);
