-- All-day tasks (plan 2026-11-29 D2): a task due on a date with no time. due_at holds the start of that day in
-- the workspace's time zone; Calendar draws it in the all-day row and Today shows it without a time.
alter table tasks add column due_all_day boolean not null default false;
alter table tasks add constraint tasks_all_day_has_date check (not due_all_day or due_at is not null);
