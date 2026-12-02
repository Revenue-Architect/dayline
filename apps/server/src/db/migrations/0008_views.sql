-- M3e dashboards (ADR-042): a saved OpenUI program with live Dayline data, optionally pinned.
create table views (
  workspace_id text not null references workspaces(id) on delete cascade,
  id text not null,
  title text not null,
  program text not null,
  pinned boolean not null default false,
  pin_order integer not null default 0,
  version integer not null default 1,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, id)
);
create index views_pinned on views (workspace_id, pin_order) where pinned;
