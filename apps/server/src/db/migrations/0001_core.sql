-- 0001_core: generated from docs/04-backend-spec.md §2 (draft 5). Keep in sync with the spec.
create type member_role     as enum ('owner','admin','member');
create type compat_status   as enum ('certified','untested','incompatible');
create type conn_status     as enum ('connected','connecting','degraded','disconnected','error');
create type card_kind       as enum ('briefing','draft','approval','followup','commitment','report','alert');
create type card_state      as enum ('open','snoozed','executing','resolved','archived');
create type card_resolution as enum ('approved','denied','done','dismissed','expired','converted','timeout');
create type card_priority   as enum ('urgent','high','normal','low');          -- enum order = sort order
create type exec_outcome    as enum ('pending','ok','error','unknown');

-- Tenancy
create table workspaces (id text primary key, name text not null, timezone text not null default 'UTC',
  settings jsonb not null default '{}', created_at timestamptz not null default now());
create table users (id text primary key, email text not null, name text not null default '', image text, timezone text, email_verified boolean not null default false,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create unique index users_email_lower on users (lower(email));
create table memberships (workspace_id text not null references workspaces on delete cascade,
  user_id text not null references users on delete cascade, role member_role not null, primary key (workspace_id, user_id));

-- Secrets (envelope-encrypted; referenced by composite FK)
create table secrets (workspace_id text not null references workspaces on delete cascade, id text not null,
  kind text not null, ciphertext bytea not null, nonce bytea not null, key_version int not null,
  created_at timestamptz not null default now(), primary key (workspace_id, id));

-- Runtime
create table runtime_connections (
  workspace_id text not null references workspaces on delete cascade, id text not null,
  type text not null,  -- validated against runtime/registry.ts (open set; no enum)
  label text not null, is_primary boolean not null default true,
  config jsonb not null,                    -- non-secret: base_url, tls_fingerprint, bridge_protocol, profile, backend …
  secret_ref text not null,
  pinned_version text, detected_version text,   -- Talon: no daemon semver on the wire (operator-entered / CLI-detected)
  bridge_protocol int,                      -- Talon: 1
  compatibility compat_status not null default 'untested',
  capability_snapshot jsonb, status conn_status not null default 'disconnected', last_error text,
  last_event_at timestamptz, created_at timestamptz not null default now(),
  primary key (workspace_id, id), foreign key (workspace_id, secret_ref) references secrets (workspace_id, id));
create unique index one_primary_runtime on runtime_connections (workspace_id) where is_primary;
create table runtime_cursors (workspace_id text not null, connection_id text not null, session_key text not null,
  cursor jsonb not null, updated_at timestamptz not null default now(),
  primary key (workspace_id, connection_id, session_key),
  foreign key (workspace_id, connection_id) references runtime_connections (workspace_id, id) on delete cascade);
create table mcp_tokens (workspace_id text not null references workspaces on delete cascade, id text not null,
  actor_type text not null check (actor_type in ('runtime','external_client')), actor_label text not null,
  connection_id text,                       -- required when actor_type='runtime'; null for secondary agents (FR-AX-1)
  token_hash bytea not null, scopes text[] not null,   -- e.g. {read} | {read,publish} | {rw}
  created_at timestamptz not null default now(),
  revoked_at timestamptz, last_used_at timestamptz, primary key (workspace_id, id),
  foreign key (workspace_id, connection_id) references runtime_connections (workspace_id, id) on delete cascade,
  check (actor_type <> 'runtime' or connection_id is not null));
create unique index mcp_tokens_active on mcp_tokens (token_hash) where revoked_at is null;

-- Chat index (bodies stay in the runtime; ADR-008)
create table chat_sessions (workspace_id text not null, id text not null, connection_id text not null,
  runtime_session_id text not null, title text, last_activity_at timestamptz, last_preview text,
  unread boolean not null default false, archived boolean not null default false,
  primary key (workspace_id, id), unique (workspace_id, connection_id, runtime_session_id),
  foreign key (workspace_id, connection_id) references runtime_connections (workspace_id, id) on delete cascade);

-- Inbox
create table cards (
  workspace_id text not null references workspaces on delete cascade, id text not null,
  kind card_kind not null, state card_state not null, resolution card_resolution, dismiss_reason text,
  dedupe_key text not null, version int not null default 1,
  title text not null check (length(title) <= 80), summary text check (length(summary) <= 280),
  body jsonb,            -- {format:'markdown', content, editable?: {fields:[{name,label,type,value}], channel?, recipients?}}
  priority card_priority not null default 'normal',
  due_at timestamptz, expires_at timestamptz, snoozed_until timestamptz, resolved_at timestamptz,
  source jsonb not null, -- {recipe?, actor, connection_id?, runtime_session_id?, runtime_request_id?, allowed_choices?[], adapter_context?}
  on_approve jsonb,      -- {type:'runtime_turn', session:'new'|'origin'|<id>, instruction, payload_fields[]}
  actions jsonb not null default '[]',
  -- proposal execution (set atomically on Approve; immutable afterwards)
  approval_nonce bytea, payload_sha256 bytea, approved_by text, approved_at timestamptz,
  execution_session_id text, execution_turn_ref text, execution_started_at timestamptz,
  execution_outcome exec_outcome,
  created_by text not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key (workspace_id, id),
  check (state <> 'snoozed' or snoozed_until is not null),
  check ((state in ('resolved','archived')) = (resolution is not null)));
create unique index cards_live_dedupe on cards (workspace_id, dedupe_key) where state in ('open','snoozed','executing');
create index cards_triage   on cards (workspace_id, state, priority, due_at nulls last);
create index cards_dedupe_history on cards (workspace_id, dedupe_key, resolved_at desc);
create index cards_snoozed  on cards (snoozed_until) where state = 'snoozed';
create index cards_expiring on cards (expires_at) where state in ('open','snoozed');
create index cards_resolved on cards (resolved_at) where state = 'resolved';
create index cards_exec     on cards (coalesce(execution_started_at, approved_at)) where state = 'executing';
create table entity_links (workspace_id text not null references workspaces on delete cascade,
  from_ref text not null, to_ref text not null,   -- '<module>:<type>:<id>', e.g. 'inbox:card:crd_…', 'calendar:event:google:acc:evt'
  kind text not null default 'related',           -- related | about | produced | source | artifact …
  meta jsonb,                                     -- display cache: {title, url, mime, size, runtime_ref}
  created_by text not null, created_at timestamptz not null default now(),
  primary key (workspace_id, from_ref, to_ref, kind));
create index entity_links_reverse on entity_links (workspace_id, to_ref);
-- one link table from v0.1 (cards use it too); refs validated at write time against registered entity types;
-- card history is read from `actions` (no separate versions table)

-- Audit & idempotency
create table actions (workspace_id text not null references workspaces on delete cascade, id text not null,
  actor text not null, verb text not null, subject text not null, before jsonb, after jsonb,   -- secrets redacted before insert
  runtime_turn_ref text, correlation_id text, at timestamptz not null default now(), primary key (workspace_id, id));
create index actions_subject on actions (workspace_id, subject, at desc);
create table idempotency_keys (workspace_id text not null references workspaces on delete cascade,
  actor text not null, key text not null, request_hash bytea not null,
  status text not null check (status in ('in_progress','completed')), status_code int, response jsonb,
  created_at timestamptz not null default now(), expires_at timestamptz not null default now() + interval '24 hours',
  primary key (workspace_id, actor, key));
create index idempotency_keys_expires on idempotency_keys (expires_at);

-- Integrations
create table integration_accounts (workspace_id text not null references workspaces on delete cascade, id text not null,
  provider text not null, kind text not null,   -- provider/kind validated against integrations registry, e.g. google/calendar
  auth_type text not null default 'oauth' check (auth_type in ('oauth','apikey')), account_email text, secret_ref text not null,
  scopes text[] not null, status text not null default 'ok' check (status in ('ok','reauth_required','error')),
  last_error text, primary key (workspace_id, id), foreign key (workspace_id, secret_ref) references secrets (workspace_id, id));
create table integration_cache (workspace_id text not null, account_id text not null,
  cache_key text not null,              -- calendar: 'window:<utc start>'; other providers define their own keys
  payload jsonb not null, fetched_at timestamptz not null, expires_at timestamptz not null,
  primary key (workspace_id, account_id, cache_key),
  foreign key (workspace_id, account_id) references integration_accounts (workspace_id, id) on delete cascade);
create table oauth_states (state text primary key, workspace_id text not null references workspaces on delete cascade,
  user_id text not null references users on delete cascade, provider text not null, pkce_verifier text not null,
  expires_at timestamptz not null);   -- single-use, 10 min; callback re-checks memberships.role in ('owner','admin')
create index oauth_states_expires on oauth_states (expires_at);

-- Module toggles (FR-SH-9)
create table workspace_modules (workspace_id text not null references workspaces on delete cascade, module_id text not null,
  enabled boolean not null default true, config jsonb not null default '{}', primary key (workspace_id, module_id));

-- Recipes & notifications
create table recipes (workspace_id text not null, id text not null, connection_id text not null,
  recipe_key text not null, version text not null, enabled boolean not null default true,
  install_mode text not null check (install_mode in ('managed','manual')), runtime_refs jsonb, schedule jsonb,
  prerequisites jsonb,                     -- {mail_tool: ok|missing|unknown, calendar: ok|missing}
  last_run_at timestamptz, primary key (workspace_id, id), unique (workspace_id, connection_id, recipe_key),
  foreign key (workspace_id, connection_id) references runtime_connections (workspace_id, id) on delete cascade);
create table push_subscriptions (workspace_id text not null references workspaces on delete cascade, id text not null,
  user_id text not null references users on delete cascade,
  endpoint text not null, keys jsonb not null, ua text, created_at timestamptz not null default now(),
  primary key (workspace_id, id), unique (workspace_id, user_id, endpoint));
create table notification_channels (workspace_id text not null references workspaces on delete cascade, id text not null,
  type text not null check (type in ('teams','slack','telegram','ntfy','email','webhook')),
  config jsonb not null default '{}', secret_ref text, enabled boolean not null default true,
  primary key (workspace_id, id), foreign key (workspace_id, secret_ref) references secrets (workspace_id, id) on delete cascade);

-- v1.0
-- tasks(workspace_id, id, title, notes, due_at, status, owner, external_ref, source_card_id …)
-- notes(workspace_id, id, title, body_md, tsv tsvector …); entity_links(workspace_id, from_ref, to_ref, kind)
