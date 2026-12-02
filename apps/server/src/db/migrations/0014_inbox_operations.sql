-- The Inbox on the common operation path (entropy plan §8, P1 and P5, 2026-11-30).
--
-- P1: card log rows use the module's verbs and full refs, like every other module's: `card.<x>` becomes
-- `inbox.card.<x>` (a person's `card.dismiss` and an agent's `card.dismissed` are both `inbox.card.dismissed`), and a
-- bare card id becomes `inbox:card:<id>`. id, at, xid, seq and payloads are kept, so feed cursors still hold.
update actions
   set verb = case when verb in ('card.dismiss', 'card.dismissed') then 'inbox.card.dismissed' else 'inbox.' || verb end,
       subject = case when position(':' in subject) = 0 then 'inbox:card:' || subject else subject end
 where verb like 'card.%';

-- P5: a card's web links are stored on the card, in the order given (the first is open_url's target);
-- entity_links holds record-to-record links only (architecture §12.3).
alter table cards add column web_links jsonb not null default '[]';

-- From the synthetic `web:url:` edges only. A url that rode on a real record edge (the old schema allowed both) is dropped:
-- the record is the link, and on the card the url would show to readers who may not see that record.
update cards c
   set web_links = w.links
  from (select l.workspace_id, substring(l.from_ref from 12) as card_id,
               jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                 'url', substring(l.to_ref from 9),
                 'kind', l.kind,
                 'title', l.meta->>'title')) order by l.created_at, l.ctid) as links
          from entity_links l
         where l.from_ref like 'inbox:card:%' and l.to_ref like 'web:url:%'
         group by l.workspace_id, substring(l.from_ref from 12)) w
 where c.workspace_id = w.workspace_id and c.id = w.card_id;

-- Real edges keep their title and lose the url.
update entity_links set meta = meta - 'url' where from_ref like 'inbox:card:%' and meta ? 'url';
delete from entity_links where to_ref like 'web:url:%';
