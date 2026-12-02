-- CRM depth (spec 2026-12-01 §3.1, ADR-054): why a deal closed, where it came from, how long it sat in each stage,
-- what was said (logged calls, meetings, emails and notes), and how often to keep in touch with a person.
-- (The spec numbered this 0016; working hours took that number in phase 2.)
alter table crm_deals add column close_reason text check (close_reason is null or close_reason in
  ('price','timing','competitor','no_budget','no_decision','not_a_fit','fit','value','relationship','referral','other'));
alter table crm_deals add column close_note text;
alter table crm_deals add column source text;
alter table crm_people add column keep_in_touch_days int check (keep_in_touch_days is null or keep_in_touch_days between 7 and 365);

create table crm_deal_stage_history (
  workspace_id text not null,
  id text not null,
  deal_id text not null,
  from_stage text,
  to_stage text not null,
  changed_at timestamptz not null default now(),
  changed_by text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, deal_id) references crm_deals (workspace_id, id) on delete cascade
);
create index crm_deal_stage_history_deal on crm_deal_stage_history (workspace_id, deal_id, changed_at);
-- One opening row per existing deal, so days in stage has a start. A closed deal's row starts when it closed.
insert into crm_deal_stage_history (workspace_id, id, deal_id, from_stage, to_stage, changed_at, changed_by)
  select workspace_id, 'dsh_' || id, id, null, stage, coalesce(closed_at, created_at), created_by from crm_deals;

create table crm_activities (
  workspace_id text not null references workspaces(id) on delete cascade,
  id text not null,
  kind text not null check (kind in ('call','meeting','email','note')),
  direction text check (direction is null or direction in ('in','out')),
  occurred_at timestamptz not null default now(),
  summary text not null,
  person_id text,
  company_id text,
  deal_id text,
  created_by text not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, id),
  check (person_id is not null or company_id is not null or deal_id is not null),
  foreign key (workspace_id, person_id) references crm_people (workspace_id, id) on delete cascade,
  foreign key (workspace_id, company_id) references crm_companies (workspace_id, id) on delete cascade,
  foreign key (workspace_id, deal_id) references crm_deals (workspace_id, id) on delete cascade
);
create index crm_activities_person on crm_activities (workspace_id, person_id, occurred_at desc);
create index crm_activities_company on crm_activities (workspace_id, company_id, occurred_at desc);
create index crm_activities_deal on crm_activities (workspace_id, deal_id, occurred_at desc);
