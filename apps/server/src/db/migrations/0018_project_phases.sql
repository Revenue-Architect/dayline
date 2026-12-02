-- Project phases (spec 2026-12-01 §3.2, ADR-055): a milestone with a start date is a span (a phase), one without is a
-- checkpoint; a phase can carry an amount to bill; tasks sit in a phase. Names keep "milestone" so nothing breaks.
-- (The spec numbered this 0017; CRM depth took that number.)
alter table project_milestones add column start_date date;
alter table project_milestones add constraint project_milestones_span check (start_date is null or due_date is null or due_date >= start_date);
alter table project_milestones add column bill_amount numeric(14,2) check (bill_amount is null or bill_amount >= 0);
alter table project_milestones add column bill_currency char(3);

create table project_task_phases (
  workspace_id text not null,
  project_id text not null,
  task_id text not null,
  milestone_id text not null,
  primary key (workspace_id, project_id, task_id),
  foreign key (workspace_id, milestone_id) references project_milestones (workspace_id, id) on delete cascade,
  foreign key (workspace_id, project_id) references projects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, task_id) references tasks (workspace_id, id) on delete cascade
);
create index project_task_phases_milestone on project_task_phases (workspace_id, milestone_id);
