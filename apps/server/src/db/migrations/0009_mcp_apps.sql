-- M3e MCP Apps host (ADR-042): MCP servers a person added, whose ui:// widgets Dayline can show.
create table mcp_app_servers (
  workspace_id text not null references workspaces(id) on delete cascade,
  id text not null,
  label text not null,
  url text not null,
  secret_ref text,
  created_by text not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, id)
);
