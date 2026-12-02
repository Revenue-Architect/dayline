-- M9 CRM (ADR-041): companies, people and deals, with federated search,
-- duplicate protection on live email/domain, and 30-day soft-delete trash.

create table crm_companies (
  workspace_id text not null references workspaces(id) on delete cascade,
  id text not null,
  name text not null,
  domain text,
  notes text,
  tags text[] not null default '{}',
  version int not null default 1,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  search tsvector generated always as (to_tsvector('simple', coalesce(name,'') || ' ' || coalesce(domain,'') || ' ' || coalesce(notes,''))) stored,
  primary key (workspace_id, id)
);

create table crm_people (
  workspace_id text not null references workspaces(id) on delete cascade,
  id text not null,
  name text not null,
  email text,
  phone text,
  job_title text,
  company_id text,
  notes text,
  tags text[] not null default '{}',
  version int not null default 1,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  search tsvector generated always as (to_tsvector('simple', coalesce(name,'') || ' ' || coalesce(email,'') || ' ' || coalesce(job_title,'') || ' ' || coalesce(notes,''))) stored,
  primary key (workspace_id, id),
  foreign key (workspace_id, company_id) references crm_companies (workspace_id, id) on delete set null (company_id)
);

create table crm_deals (
  workspace_id text not null references workspaces(id) on delete cascade,
  id text not null,
  title text not null,
  stage text not null default 'lead' check (stage in ('lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost')),
  amount numeric(14,2),
  currency char(3),
  expected_close date,
  closed_at timestamptz,
  company_id text,
  person_id text,
  notes text,
  tags text[] not null default '{}',
  version int not null default 1,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  search tsvector generated always as (to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(notes,''))) stored,
  primary key (workspace_id, id),
  check ((amount is null and currency is null) or (amount is not null and currency is not null and amount >= 0 and currency ~ '^[A-Z]{3}$')),
  foreign key (workspace_id, company_id) references crm_companies (workspace_id, id) on delete set null (company_id),
  foreign key (workspace_id, person_id) references crm_people (workspace_id, id) on delete set null (person_id)
);

create index crm_companies_search on crm_companies using gin (search);
create index crm_people_search on crm_people using gin (search);
create index crm_deals_search on crm_deals using gin (search);

create unique index crm_people_email_unique on crm_people (workspace_id, lower(email)) where email is not null and deleted_at is null;
create unique index crm_companies_domain_unique on crm_companies (workspace_id, lower(domain)) where domain is not null and deleted_at is null;

create index crm_companies_name on crm_companies (workspace_id, lower(name));
create index crm_deals_stage on crm_deals (workspace_id, stage);
create index crm_people_company on crm_people (workspace_id, company_id);
create index crm_deals_company on crm_deals (workspace_id, company_id);
