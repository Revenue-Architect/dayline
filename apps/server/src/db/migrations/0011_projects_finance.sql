-- Projects (ADR-043) and Finance (ADR-044): the second and third business modules, on the module contract.
-- Relations inside a module are typed columns; anything across modules (a client company, a project's
-- tasks, an invoice's project) is an entity_links row. Foundations follow KaizenOS's project planning and
-- invoice lifecycle, without anything specific to Kaizen.

create table projects (
  workspace_id text not null references workspaces(id) on delete cascade,
  id text not null,
  name text not null,
  status text not null default 'active' check (status in ('planned', 'active', 'on_hold', 'done', 'cancelled')),
  health text check (health in ('on_track', 'at_risk', 'off_track')),
  start_date date,
  target_date date,
  completed_at timestamptz,
  summary text,
  tags text[] not null default '{}',
  version int not null default 1,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  search tsvector generated always as (to_tsvector('simple', coalesce(name,'') || ' ' || coalesce(summary,''))) stored,
  primary key (workspace_id, id)
);
create index projects_search on projects using gin (search);
create index projects_status on projects (workspace_id, status) where deleted_at is null;

-- Milestones (phases) belong to one project, in order; done when done_at is set.
create table project_milestones (
  workspace_id text not null,
  id text not null,
  project_id text not null,
  title text not null,
  due_date date,
  done_at timestamptz,
  position int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, id),
  foreign key (workspace_id, project_id) references projects (workspace_id, id) on delete cascade
);
create index project_milestones_project on project_milestones (workspace_id, project_id, position);

create table finance_invoices (
  workspace_id text not null references workspaces(id) on delete cascade,
  id text not null,
  number text not null,
  status text not null default 'draft' check (status in ('draft', 'sent', 'paid', 'void')),
  bill_to text,
  issue_date date,
  due_date date,
  currency char(3) not null,
  tax_rate numeric(6,4) not null default 0 check (tax_rate >= 0 and tax_rate < 1),
  notes text,
  sent_at timestamptz,
  paid_at timestamptz,
  voided_at timestamptz,
  version int not null default 1,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as (to_tsvector('simple', coalesce(number,'') || ' ' || coalesce(bill_to,'') || ' ' || coalesce(notes,''))) stored,
  primary key (workspace_id, id),
  unique (workspace_id, number)
);
create index finance_invoices_search on finance_invoices using gin (search);
create index finance_invoices_status on finance_invoices (workspace_id, status);

create table finance_invoice_lines (
  workspace_id text not null,
  id text not null,
  invoice_id text not null,
  description text not null,
  quantity numeric(12,2) not null default 1 check (quantity > 0),
  unit_price numeric(14,2) not null check (unit_price >= 0),
  position int not null default 0,
  primary key (workspace_id, id),
  foreign key (workspace_id, invoice_id) references finance_invoices (workspace_id, id) on delete cascade
);
create index finance_invoice_lines_invoice on finance_invoice_lines (workspace_id, invoice_id, position);

create table finance_payments (
  workspace_id text not null,
  id text not null,
  invoice_id text not null,
  amount numeric(14,2) not null check (amount > 0),
  paid_on date not null,
  method text,
  note text,
  created_by text not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, id),
  foreign key (workspace_id, invoice_id) references finance_invoices (workspace_id, id) on delete cascade
);
create index finance_payments_invoice on finance_payments (workspace_id, invoice_id);

create table finance_expenses (
  workspace_id text not null references workspaces(id) on delete cascade,
  id text not null,
  description text not null,
  category text not null default 'other' check (category in ('software', 'hardware', 'subcontractor', 'travel', 'office', 'other')),
  vendor text,
  amount numeric(14,2) not null check (amount > 0),
  currency char(3) not null,
  incurred_on date not null,
  billable boolean not null default false,
  invoice_id text,
  notes text,
  version int not null default 1,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as (to_tsvector('simple', coalesce(description,'') || ' ' || coalesce(vendor,'') || ' ' || coalesce(notes,''))) stored,
  primary key (workspace_id, id),
  foreign key (workspace_id, invoice_id) references finance_invoices (workspace_id, id) on delete set null (invoice_id)
);
create index finance_expenses_search on finance_expenses using gin (search);
create index finance_expenses_incurred on finance_expenses (workspace_id, incurred_on desc);
