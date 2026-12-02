-- The change feed is read in (xid, seq) order, not seq alone: a transaction with a lower xid can
-- commit a higher seq while an older one is still open, and a seq-only cursor would then skip the
-- older row once it commits. Every row with xid < the reader's snapshot xmin is final, and any later
-- row has a larger xid, so an (xid, seq) cursor never skips.
alter table mcp_tokens add column feed_cursor_xid xid8 not null default '0';
alter table mcp_tokens alter column feed_cursor set default 0;
create index actions_feed_xid on actions (workspace_id, xid, seq);
