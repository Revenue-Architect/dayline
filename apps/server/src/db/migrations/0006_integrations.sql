-- Integrations settled with the first provider (M3c, Google Calendar). The tables were created ahead in 0001
-- ("not settled"); this adds what the calendar needs: the non-secret choices (the calendars read) and an
-- order, and one account per provider identity in a workspace (reconnecting updates it).
alter table integration_accounts add column config jsonb not null default '{}';
alter table integration_accounts add column created_at timestamptz not null default now();
create unique index integration_accounts_identity on integration_accounts (workspace_id, provider, kind, account_email);
