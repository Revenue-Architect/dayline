-- M8 full Tasks and Notes (FR-TK-2, FR-NB-3): priority, tags, one-level subtasks,
-- cancelled status, owner, external_ref, reminder_at, and 30-day soft-delete trash.

alter table tasks add column priority smallint check (priority is null or priority between 1 and 3);
alter table tasks add column tags text[] not null default '{}';
alter table tasks add column parent_id text;
alter table tasks add column owner text;
alter table tasks add column external_ref text;
alter table tasks add column reminder_at timestamptz;
alter table tasks add column deleted_at timestamptz;

alter table tasks drop constraint if exists tasks_status_check;
alter table tasks add constraint tasks_status_check check (status in ('open', 'done', 'cancelled'));
alter table tasks add constraint tasks_parent_not_self check (parent_id is null or parent_id <> id);
alter table tasks add constraint tasks_parent_fk foreign key (workspace_id, parent_id) references tasks (workspace_id, id) on delete set null (parent_id);

create index tasks_tags on tasks using gin (tags);
create index tasks_parent on tasks (workspace_id, parent_id) where parent_id is not null;
create index tasks_active on tasks (workspace_id, status, priority nulls last, due_at nulls last) where deleted_at is null;
create index tasks_deleted on tasks (deleted_at) where deleted_at is not null;

alter table notes add column deleted_at timestamptz;
create index notes_active on notes (workspace_id, updated_at desc) where deleted_at is null;
create index notes_deleted on notes (deleted_at) where deleted_at is not null;
