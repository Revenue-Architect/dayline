-- The occurrence whose completion made this task. Completing or reopening it finds its own next one by this, not by the
-- title and rule: two repeating tasks can share both, and a next one can be renamed.
alter table tasks add column repeat_of text;
-- Next ones made before this: created in the same transaction as the completion that made them, so the action log has
-- both at one instant, whatever has been renamed or reopened since.
update tasks n set repeat_of = substring(done.subject from 12)
  from actions made join actions done on done.workspace_id = made.workspace_id and done.at = made.at and done.verb = 'tasks.task.completed' and done.actor = made.actor and done.subject <> made.subject
  where made.workspace_id = n.workspace_id and made.verb = 'tasks.task.created' and made.subject = 'tasks:task:' || n.id and n.recurrence_rule is not null;
create index tasks_repeat_of on tasks (workspace_id, repeat_of) where repeat_of is not null;
