-- Agent-assigned tasks (ADR-038, ADR-029 revised): a task belongs to the person or to the agent.
-- A task assigned to the agent is Dayline's persistent objective; assigning one is a wake verb.
alter table tasks add column assignee text not null default 'person' check (assignee in ('person', 'agent'));
create index tasks_agent_open on tasks (workspace_id) where assignee = 'agent' and status = 'open';
