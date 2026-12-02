-- Task planning (spec 2026-12-01 §3.0, ADR-053): a planned time and length separate from the deadline, the time it
-- took, a repeat rule (only the next occurrence exists), who the task waits on, and one task blocking another.
alter table tasks add column planned_at timestamptz;
alter table tasks add column estimate_minutes int check (estimate_minutes is null or estimate_minutes between 5 and 1440);
alter table tasks add column actual_minutes int check (actual_minutes is null or actual_minutes between 0 and 100000);
alter table tasks add column recurrence_rule text;
alter table tasks add column waiting_on text;
create index tasks_planned on tasks (workspace_id, planned_at) where planned_at is not null and deleted_at is null;

create table task_dependencies (
  workspace_id text not null,
  blocker_id text not null,
  blocked_id text not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, blocker_id, blocked_id),
  check (blocker_id <> blocked_id),
  foreign key (workspace_id, blocker_id) references tasks (workspace_id, id) on delete cascade,
  foreign key (workspace_id, blocked_id) references tasks (workspace_id, id) on delete cascade
);
create index task_dependencies_blocked on task_dependencies (workspace_id, blocked_id);
