-- Working hours (spec 2026-12-01 §3.3, ADR-053): the window free time is found in and a day's load is measured
-- against. Monday to Friday, 9:00 to 17:00 by default. (The spec numbered this 0018; CRM and Projects take the next.)
alter table workspaces add column working_hours jsonb not null default '{"days":[1,2,3,4,5],"start":"09:00","end":"17:00"}';
