-- The occurrence whose completion made this task. Completing or reopening it finds its own next one by this, not by the
-- title and rule: two repeating tasks can share both, and a next one can be renamed.
alter table tasks add column repeat_of text;
-- Next ones made before this: created in the same transaction as the completion that made them.
update tasks n set repeat_of = p.id from tasks p
  where p.workspace_id = n.workspace_id and p.id <> n.id and n.recurrence_rule is not null and p.recurrence_rule = n.recurrence_rule
    and p.completed_at is not null and n.created_at = p.completed_at;
create index tasks_repeat_of on tasks (workspace_id, repeat_of) where repeat_of is not null;
