import { randomUUID } from "node:crypto";
import { withTx, type Db, type Tx } from "../../db/pool.js";
import { newId } from "../../core/ids.js";
import type { OperationRunner } from "../../core/operations.js";
import { AppError } from "../../core/errors.js";
import { canonicalJson } from "../../core/idempotency.js";
import type { WatchRequestKind } from "../../core/mcp-apps.js";
import { WATCH_ALLOWED_SQL } from "../../core/module-state.js";
import type { InboxService } from "../inbox/service.js";
import { nextDigestAt, resolveDigestWallTime, resolveTimeZone } from "./digest-time.js";
import type { ReadResult, WatchRead, WatchRow } from "./watch-read.js";

const external = (w: WatchRow) => w.source === "mcp" || w.source === "composio";
const taskCoveredByExplicitWatch = `exists(select 1 from watches x where x.workspace_id=$1 and x.task_id=t_id and x.state='active'
  and (x.source in ('mcp','composio') or (x.source='local' and (x.config->>'delivery' is distinct from 'webhook' or x.config ? 'deadline'))))`;

async function timed<T>(call: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([call, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Source timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

/** A new observation replaces any unfinished decision for this same responsibility. */
async function queueCheck(tx: Tx, w: WatchRow, reason: string, evidence: unknown) {
  const args = [w.workspace_id, w.id];
  const { rows: [current] } = await tx.query(
    "update watches set revision=revision+1,updated_at=now() where workspace_id=$1 and id=$2 and state='active' returning revision", args);
  if (!current) return [];
  await tx.query(`update watch_work set status='superseded',updated_at=now()
    where workspace_id=$1 and watch_id=$2 and status in ('pending','running','attention')`, args);
  const retired = await tx.query<{ id: string }>(`update cards c set state='resolved',resolution='dismissed',resolved_at=now(),snoozed_until=null,
    dismiss_reason='The underlying information changed',version=version+1,updated_at=now()
    from watch_work p where c.workspace_id=$1 and p.workspace_id=c.workspace_id and p.watch_id=$2 and c.watch_work_id=p.id
    and c.state in ('open','snoozed') and coalesce(c.execution_outcome::text,'') not in ('unknown','error')
    and (c.kind in ('draft','approval','followup') or c.on_approve is not null) returning c.id`, args);
  await tx.query(`insert into watch_work(workspace_id,id,watch_id,revision,reason,evidence)
    values($1,$2,$3,$4,$5,$6)`, [w.workspace_id,newId("wrk"),w.id,current.revision,reason,JSON.stringify(evidence)]);
  return retired.rows.map(r => r.id);
}

export class WatchChecks {
  constructor(private db: Db, private inbox: InboxService, private read: WatchRead,
    private wake: (ws: string) => Promise<void>, private clock = Date.now, private ops?: OperationRunner,
    public onRequest?: (event: { workspaceId: string; watchId: string; source: string; kind: WatchRequestKind }) => void) {}

  /** True while a resource watch's URI is subscribed on a live connection: it waits for a change instead of polling. */
  live?: (w: WatchRow) => boolean;

  /** Active watches a subscription can cover: an MCP resource, checked continuously. Server id to resource URIs. */
  async subscribable(ws: string) {
    const rows = await this.db.query<{ server: string; uri: string }>(`select distinct w.config->>'serverId' as server, w.config->>'resourceUri' as uri
      from watches w where w.workspace_id=$1 and w.state='active' and w.source='mcp' and w.config ? 'resourceUri' and w.config ? 'serverId'
      and w.config->>'delivery' is distinct from 'webhook' and w.config->>'mode' is distinct from 'deadline' and ${WATCH_ALLOWED_SQL}`, [ws]);
    const wanted = new Map<string, Set<string>>();
    for (const r of rows.rows) wanted.set(r.server, (wanted.get(r.server) ?? new Set()).add(r.uri));
    return wanted;
  }

  /** A change notice (or a reconnection) is a hint: the watches read their source once, now. */
  async hint(ws: string, serverId: string, uri?: string) {
    await this.db.query(`update watches w set next_check_at=now(),snapshot=snapshot||jsonb_build_object('event',$4::text)
      where w.workspace_id=$1 and w.state='active' and w.source='mcp' and w.config->>'serverId'=$2 and ($3::text is null or w.config->>'resourceUri'=$3)
      and w.config ? 'resourceUri' and w.config->>'delivery' is distinct from 'webhook' and w.config->>'mode' is distinct from 'deadline'`, [ws, serverId, uri ?? null, randomUUID()]);
    await this.sweep(ws);
  }

  /** A dropped subscription: its watches poll on their own interval until it is back. */
  async degraded(ws: string, serverId: string) {
    await this.db.query(`update watches w set next_check_at=least(coalesce(w.next_check_at,'infinity'::timestamptz),
      now()+make_interval(mins=>coalesce((w.config->>'intervalMinutes')::int,15)))
      where w.workspace_id=$1 and w.state='active' and w.source='mcp' and w.config->>'serverId'=$2 and w.config ? 'resourceUri'
      and w.config->>'delivery' is distinct from 'webhook' and w.config->>'mode' is distinct from 'deadline'`, [ws, serverId]);
  }

  private async coverage(w: WatchRow, restored: boolean) {
    if (!this.ops) return;
    const scope = { workspaceId:w.workspace_id, actor:"system:watches", role:"agent" as const };
    const dedupe_key = "watch-connection:"+w.id;
    if (!restored) {
      await this.ops.run(scope,"inbox_publish",{kind:"alert",dedupe_key,title:"Check the connection for "+w.title.slice(0,52),
        summary:"Open Watching in the Agent panel. This source could not be read. Dayline will retry automatically."});
    } else {
      const card = await this.inbox.get(w.workspace_id,{dedupeKey:dedupe_key});
      if (card && (card.state==="open" || card.state==="snoozed"))
        await this.ops.run(scope,"inbox_update",{card_id:card.id,resolve:"done"});
    }
  }

  /** Reminders added since installation only. A replacement date invalidates the old occurrence. */
  private async reminders(ws: string) {
    await this.db.query(`insert into watches(workspace_id,id,task_id,watch_key,title,source,config,next_check_at)
      select t.workspace_id,'wat_'||md5(t.id||t.reminder_at::text),t.id,'reminder:'||t.id||':'||extract(epoch from t.reminder_at),t.title,'tasks',
      jsonb_build_object('subject',t.id,'condition','Review the waiting task and prepare a follow-up if still needed','deadline',t.reminder_at,'mode','deadline'),t.reminder_at
      from tasks t where t.workspace_id=$1 and t.status='open' and t.deleted_at is null and t.reminder_at is not null
      and t.updated_at >= (select applied_at from schema_migrations where name='0021_watches.sql')
      and not exists(select 1 from workspace_modules m where m.workspace_id=t.workspace_id and m.module_id='tasks' and not m.enabled)
      and not ${taskCoveredByExplicitWatch.replace("t_id", "t.id")}
      on conflict do nothing`, [ws]);
    await this.db.query(`with stopped as (
      update watches w set state='stopped',revision=revision+1,lease_id=null,lease_until=null,next_check_at=null,updated_at=now()
      where w.workspace_id=$1 and w.state <> 'stopped' and w.task_id is not null and (
        not exists (
          select 1 from tasks t where t.workspace_id=w.workspace_id and t.id=w.task_id and t.status='open' and t.deleted_at is null
          and (w.source <> 'tasks' or (t.reminder_at is not null and w.watch_key='reminder:'||t.id||':'||extract(epoch from t.reminder_at)))
        )
        or (w.source='tasks' and exists(
          select 1 from watches x where x.workspace_id=w.workspace_id and x.task_id=w.task_id and x.id<>w.id and x.state='active'
          and (x.source in ('mcp','composio') or (x.source='local' and (x.config->>'delivery' is distinct from 'webhook' or x.config ? 'deadline')))
        ))
      ) returning w.id
    )
    update watch_work set status='superseded',updated_at=now()
    where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`, [ws]);
  }

  async sweep(ws: string) {
    await this.reminders(ws);
    // A paused, stopped or revised responsibility cannot leave a stale proposal in the decision queue.
    const obsolete = await this.db.query<{id:string}>(`update cards c set state='resolved',resolution='dismissed',resolved_at=now(),
      snoozed_until=null,
      dismiss_reason=case when w.state='paused' then 'Watch paused' when w.state='stopped' then 'Watch stopped' else 'Watch changed' end,
      version=version+1,updated_at=now() from watch_work p
      join watches w on w.workspace_id=p.workspace_id and w.id=p.watch_id
      where c.workspace_id=$1 and p.workspace_id=c.workspace_id and c.watch_work_id=p.id and c.state in ('open','snoozed')
      and coalesce(c.execution_outcome::text,'') not in ('unknown','error')
      and (w.state <> 'active' or w.revision <> c.watch_revision)
      and (c.kind in ('draft','approval','followup') or c.on_approve is not null) returning c.id`,[ws]);
    for (const card of obsolete.rows) await this.inbox.refreshCard(ws,card.id);
    const due = await this.db.query<WatchRow>(`select * from watches w where workspace_id=$1 and state='active' and next_check_at <= $2
      and (lease_until is null or lease_until < now()) and ${WATCH_ALLOWED_SQL} order by next_check_at`, [ws, new Date(this.clock())]);
    for (const w of due.rows.filter(w => !external(w))) await this.check(w);
    await this.wake(ws);
    const requests = new Map<string, Promise<ReadResult>>();
    const remote = due.rows.filter(external);
    const worker = async () => {
      for (let w = remote.shift(); w; w = remote.shift()) await this.check(w, requests);
    };
    await Promise.all(Array.from({ length: Math.min(4, remote.length) }, worker));
  }

  /** Notifications are hints. Reread authoritative data once, even for an out-of-order delivery. */
  async event(ws: string, id: string, eventId: string, subject: string, event: string) {
    const now = new Date(this.clock());
    const outcome = await withTx(this.db, async tx => {
      const w = (await tx.query<WatchRow>(`select * from watches w where workspace_id=$1 and id=$2 and state='active' and ${WATCH_ALLOWED_SQL} for update`, [ws,id])).rows[0];
      if (!w || w.config.subject !== subject || w.config.delivery !== "webhook") return { accepted: false, retired: [] as string[] };
      const added = await tx.query("insert into watch_events(workspace_id,watch_id,event_id) values($1,$2,$3) on conflict do nothing", [ws,id,eventId]);
      if (!added.rowCount) return { accepted: false, retired: [] as string[] };
      if (external(w)) {
        await tx.query(`update watches set next_check_at=least(now(),$4::timestamptz),snapshot=snapshot||jsonb_build_object('event',$3::text) where workspace_id=$1 and id=$2`, [ws,id,eventId,now]);
        return { accepted: true, retired: [] as string[] };
      }
      const retired = await queueCheck(tx,w,"Webhook received",{ subject, event, eventId, condition:w.config.condition });
      await tx.query("update watches set checks=checks+1,last_checked_at=$3 where workspace_id=$1 and id=$2", [ws,id,now]);
      return { accepted: true, retired };
    });
    for (const cardId of outcome.retired) await this.inbox.refreshCard(ws, cardId);
    return outcome.accepted;
  }

  async refresh(ws: string, workId?: string, cardId?: string) {
    if (!workId && !cardId) return;
    const w = (await this.db.query<WatchRow>(`select w.* from watches w join watch_work p on p.workspace_id=w.workspace_id and p.watch_id=w.id
      where w.workspace_id=$1 and p.id=coalesce($2,(select watch_work_id from cards where workspace_id=$1 and id=$3))
      and w.state='active' and w.revision=p.revision and ${WATCH_ALLOWED_SQL}`,[ws,workId,cardId])).rows[0];
    if (!w && cardId) {
      const bound = await this.db.query("select 1 from cards where workspace_id=$1 and id=$2 and watch_work_id is not null and state in ('open','snoozed')",[ws,cardId]);
      if (bound.rowCount) throw new AppError("CONFLICT_STATE","This watch changed or its source is unavailable. Refresh the draft.");
    }
    if (w && external(w)) await this.check(w, undefined, true);
  }

  private async check(w: WatchRow, shared?: Map<string, Promise<ReadResult>>, interactive = false) {
    const ws = w.workspace_id, now = this.clock(), key = randomUUID(), c = w.config;
    const args = [ws,w.id,w.revision,key];
    const claim = await this.db.query(`update watches set lease_id=$4,lease_until=now()+interval '1 minute'
      where workspace_id=$1 and id=$2 and revision=$3 and state='active' and (lease_until is null or lease_until<now())
      and snapshot=$5::jsonb and ($6 or next_check_at<=$7)`,[...args,JSON.stringify(w.snapshot),interactive,new Date(now)]);
    if (!claim.rowCount) {
      if (interactive) throw new AppError("CONFLICT_STATE","This source is being checked. Please retry.");
      return;
    }
    let calls = 0;
    const defaultKind: WatchRequestKind = interactive ? "final_check" : w.last_error ? "retry" : "read";
    let result: ReadResult = { snapshot:{ ...w.snapshot } };
    try {
      if (external(w)) {
        const {condition: _condition, intervalMinutes: _interval, ...binding} = c;
        const readKey = canonicalJson([w.source,binding,w.snapshot,!!w.last_checked_at]);
        let request = shared?.get(readKey);
        if (!request) {
          request = timed(this.read(w, (kind) => {
            calls++;
            this.onRequest?.({
              workspaceId: ws,
              watchId: w.id,
              source: w.source,
              kind: !kind || kind === "read" ? defaultKind : kind,
            });
          }), interactive ? 3000 : 25000);
          shared?.set(readKey,request);
        }
        result = structuredClone(await request);
      } else if (w.source === "digest") {
        const rows = await this.db.query(`select id,title from tasks where workspace_id=$1 and status='open' and deleted_at is null
          and (due_at <= $2 or reminder_at <= $2) order by due_at`,[ws,new Date(now+86400000)]);
        if (rows.rowCount) result = { snapshot:{ ...w.snapshot }, reason:"Daily briefing",evidence:rows.rows };
      } else {
        result.reason = c.condition || w.title;
      }
    } catch {
      const message = "Couldn't verify the source. Check the connection and retry.";
      let digestWallTime: string | null = null;
      if (w.source === "digest") {
        const wsTz = await this.db.query<{ timezone: string | null }>("select timezone from workspaces where id=$1", [ws]).then(r => r.rows[0]?.timezone, () => null);
        const tz = resolveTimeZone(c.timezone || wsTz);
        digestWallTime = resolveDigestWallTime(w.snapshot.wallTime, tz, [c.deadline, w.next_check_at], now);
      }
      const failed = await this.db.query(`update watches set last_error=$5,requests=requests+$6,checks=checks+1,lease_id=null,lease_until=null,
        next_check_at=$7,
        snapshot=case when $8::text is null then snapshot else snapshot||jsonb_build_object('wallTime',$8::text) end
        where workspace_id=$1 and id=$2 and revision=$3 and lease_id=$4`,[...args,message,calls,new Date(now+5*60_000),digestWallTime]);
      if (failed.rowCount && !w.last_error) await this.coverage(w,false);
      if (interactive) throw new AppError("CONFLICT_STATE",message+" Last checked: "+(w.last_checked_at ?? "never")+". Nothing sent.");
      return;
    }
    const s = result.snapshot;
    let next: number | null = null;
    if (external(w)) {
      const deadline = c.deadline && c.deadline !== s.deadline ? Date.parse(c.deadline) : NaN;
      next = c.delivery !== "webhook" && c.mode !== "deadline" && !(c.resourceUri && this.live?.(w)) ? now + (c.intervalMinutes || 15)*60000 : null;
      if (deadline <= now) {
        s.deadline = c.deadline;
        if (!s.replied) result.reason ??= "Follow-up due";
      } else if (deadline > now && !s.replied) next = Math.min(next ?? deadline, deadline);
    } else if (w.source === "digest") {
      const wsTz = (await this.db.query<{ timezone: string | null }>("select timezone from workspaces where id=$1",[ws])).rows[0]?.timezone;
      const tz = resolveTimeZone(c.timezone || wsTz);
      const wallTime = resolveDigestWallTime(s.wallTime, tz, [c.deadline, w.next_check_at], now);
      s.wallTime = wallTime;
      next = nextDigestAt(wallTime, tz, now);
    } else if (c.deadline && Date.parse(c.deadline) <= now) {
      s.deadline = c.deadline;
    }
    const changed = await withTx(this.db, async tx => {
      const update = await tx.query(`update watches set
        next_check_at=case when snapshot->>'event' is distinct from $9::text then $7::timestamptz else $5::timestamptz end,
        snapshot=($6::jsonb - 'event') || case when snapshot->>'event' is distinct from $9::text then jsonb_build_object('event',snapshot->'event') else '{}'::jsonb end,
        last_checked_at=$7::timestamptz,last_error=null,checks=checks+1,requests=requests+$8,lease_id=null,lease_until=null
        where workspace_id=$1 and id=$2 and revision=$3 and lease_id=$4 and state='active' returning id`,
        [...args,next == null ? null : new Date(next),JSON.stringify(s),new Date(now),calls,w.snapshot.event]);
      if (!update.rowCount) return null;
      return result.reason ? queueCheck(tx,w,result.reason,{ subject:c.subject,condition:c.condition,change:result.evidence }) : [];
    });
    if (changed) for (const id of changed) await this.inbox.refreshCard(ws,id);
    if (changed && w.last_error) await this.coverage(w,true);
    if (changed && result.reason) await this.wake(ws);
    if (interactive && (!changed || result.reason)) throw new AppError("CONFLICT_STATE","New evidence arrived. Review the updated follow-up.");
  }
}
