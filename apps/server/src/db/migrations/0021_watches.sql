-- Proactive checks: persistent responsibilities and their revisioned work.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table watches (
  workspace_id text not null references workspaces on delete cascade,
  id text not null,
  task_id text,
  watch_key text not null,
  title text not null,
  source text not null check (char_length(source) between 1 and 40),
  config jsonb not null default '{}',
  state text not null default 'active' check (state in ('active','paused','stopped')),
  revision int not null default 1 check (revision > 0),
  next_check_at timestamptz default now(),
  last_checked_at timestamptz,
  last_error text,
  snapshot jsonb not null default '{}',
  lease_id text,
  lease_until timestamptz,
  checks int not null default 0 check (checks >= 0),
  requests int not null default 0 check (requests >= 0),
  turns int not null default 0 check (turns >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, id),
  unique (workspace_id, watch_key),
  foreign key (workspace_id, task_id) references tasks (workspace_id, id) on delete set null (task_id),
  check ((lease_id is null) = (lease_until is null))
);
create index watches_task on watches (workspace_id, task_id) where task_id is not null;
create index watches_due on watches (workspace_id, next_check_at) where state = 'active' and next_check_at is not null;
create index watches_lease on watches (workspace_id, lease_until) where lease_until is not null;

create table watch_events (
  workspace_id text not null,
  watch_id text not null,
  event_id text not null,
  received_at timestamptz not null default now(),
  primary key (workspace_id, watch_id, event_id),
  foreign key (workspace_id, watch_id) references watches (workspace_id, id) on delete cascade
);

create table watch_work (
  workspace_id text not null references workspaces on delete cascade,
  id text not null,
  watch_id text not null,
  revision int not null check (revision > 0),
  reason text not null,
  evidence jsonb not null default '{}',
  status text not null default 'pending' check (status in ('pending','running','attention','done','waiting','superseded','no_action')),
  run_id text,
  result jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, id),
  unique (workspace_id, watch_id, revision),
  unique (workspace_id, id, revision),
  foreign key (workspace_id, watch_id) references watches (workspace_id, id) on delete cascade
);
create index watch_work_status on watch_work (workspace_id, status, created_at);

alter table cards
  add column watch_work_id text,
  add column watch_revision int,
  add constraint cards_watch_work_pair check ((watch_work_id is null) = (watch_revision is null)),
  add constraint cards_watch_work_revision_fk
    foreign key (workspace_id, watch_work_id, watch_revision)
    references watch_work (workspace_id, id, revision)
    on delete set null (watch_work_id, watch_revision);
create index cards_watch_work_ref on cards (workspace_id, watch_work_id, watch_revision) where watch_work_id is not null;
