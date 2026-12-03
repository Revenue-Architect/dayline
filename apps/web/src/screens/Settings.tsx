import { useEffect, useState } from "react";
import { agentStatus } from "../lib/agent-status";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Alert, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, CopyButton, Field, Input, SegmentedTabs, Separator, StatusDot, Switch, toast } from "@dayline/ui";
import { setThemePref, useTheme, type ThemePref } from "../lib/theme";
import type { CalendarAccount, ModuleInfo } from "@dayline/contracts";
import { api, ApiError, type AgentToken, type IntegrationsInfo } from "../lib/api";
import { relative } from "../lib/time";
import { useModules } from "../lib/modules";
import { DEFAULT_HOURS, useSession } from "../lib/session";

import { disablePush, enablePush, pushState } from "../lib/push";
import { ConfirmButton } from "../components/ConfirmButton";
import { StatusPill } from "../components/StatusPill";

/** A read-only value with a copy button (token reveal, workspace facts). */
function CopyRow({ label, value, secret, copy = true }: { label: string; value: string; secret?: boolean; copy?: boolean }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[12.5px] font-semibold text-ink-muted">{label}</span>
      <div className="flex items-center gap-2 rounded-control bg-panel-sunk min-h-10 py-1.5 pr-1.5 pl-3">
        {copy ? <code className={"min-w-0 flex-1 truncate font-mono text-[12.5px]" + (secret ? " select-all" : "")}>{value}</code> : <span className="min-w-0 flex-1 truncate text-sm">{value}</span>}
        {copy && <CopyButton content={value} variant="ghost" size="sm" aria-label={`Copy ${label.toLowerCase()}`} />}
      </div>
    </div>
  );
}

/** Modules (ADR-026): every capability is a module you can turn on or off; the Inbox is always on. */
function ModulesCard() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const { modules } = useModules();
  const change = useMutation({
    mutationFn: (v: { id: string; patch: { enabled: boolean } }) => api.setModule(ws.id, v.id, v.patch),
    onSuccess: (r) => { qc.setQueryData(["modules", ws.id], r); qc.invalidateQueries(); },
  });
  const row = (m: ModuleInfo) => (
    <div key={m.id} className="flex flex-col gap-2 border-t border-line pt-3.5 first:border-t-0 first:pt-0">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div id={`mod-${m.id}`} className="font-semibold">{m.title}</div>
        </div>
        {m.core ? <span className="shrink-0 text-xs font-semibold text-ink-muted">Always on</span>
          : <Switch aria-labelledby={`mod-${m.id}`} checked={m.enabled} disabled={change.isPending} onCheckedChange={(enabled) => change.mutate({ id: m.id, patch: { enabled } })} />}
      </div>
    </div>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Modules</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3.5">
        {change.error && <Alert variant="error">{(change.error as Error).message}</Alert>}
        {modules.map(row)}
      </CardContent>
    </Card>
  );
}

/** When the agent starts unasked, in the person's words; a module without a line here keeps its title. */
const STARTS: Record<string, { when: string; does: string }> = {
  notes: { when: "I save a note", does: "It reads the note and turns promises into tasks." },
  crm: { when: "A deal changes stage or I add a person", does: "It checks the next step and what's missing." },
  projects: { when: "I start a project or finish a milestone", does: "It checks what the change moves." },
  finance: { when: "An invoice is paid", does: "It closes the follow-ups tied to it." },
};

/**
 * What the agent does on its own (ADR-060): one list, so there is one answer to "when does my agent start?". A task given
 * to it is not here: that always starts it.
 */
function StartsOnItsOwn() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const { modules } = useModules();
  const status = useQuery({ queryKey: ["agent-status", ws.id], queryFn: () => api.agentStatus(ws.id) });
  const change = useMutation({
    mutationFn: (v: { id: string; wake: boolean }) => api.setModule(ws.id, v.id, { wake: v.wake }),
    onSuccess: (r) => qc.setQueryData(["modules", ws.id], r),
  });
  const rows = modules.filter((m) => m.enabled && m.wakeOn.length > 0);
  const hb = status.data?.heartbeat;
  const every = hb && (hb.intervalMinutes % 60 === 0 ? (hb.intervalMinutes === 60 ? "hour" : `${hb.intervalMinutes / 60} hours`) : `${hb.intervalMinutes} minutes`);
  return (
    <section aria-labelledby="starts-own" className="flex flex-col gap-3 border-t border-line pt-3.5">
      <h3 id="starts-own" className="m-0 text-[12.5px] font-semibold text-ink-muted">Starts on its own when</h3>
      {change.error && <Alert variant="error">{(change.error as Error).message}</Alert>}
      {rows.map((m) => (
        <div key={m.id} className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div id={`start-${m.id}`} className="text-sm font-semibold">{STARTS[m.id]?.when ?? m.title}</div>
            {STARTS[m.id] && <p id={`start-${m.id}-does`} className="m-0 text-[13px] text-ink-muted">{STARTS[m.id]!.does}</p>}
          </div>
          <Switch aria-labelledby={`start-${m.id}`} aria-describedby={STARTS[m.id] ? `start-${m.id}-does` : undefined} checked={m.wake} disabled={change.isPending} onCheckedChange={(wake) => change.mutate({ id: m.id, wake })} />
        </div>
      ))}
      {hb && <p className="m-0 text-[13px] text-ink-muted">
        {<>{hb.enabled ? `Checks in every ${every}.` : "Doesn't check in by itself."} <Link to="/chat" search={{ agent: "overview" }} className="font-semibold text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-current">Change</Link></>}
      </p>}
    </section>
  );
}

/** Notifications on this device (ADR-034): only cards that need you now, and each at most once. */
function NotificationsCard() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const state = useQuery({ queryKey: ["push-state"], queryFn: pushState });
  const toggle = useMutation({ mutationFn: (on: boolean) => (on ? enablePush(ws.id) : disablePush(ws.id)), onSettled: () => qc.invalidateQueries({ queryKey: ["push-state"] }) });
  const test = useMutation({ mutationFn: () => api.pushTest(ws.id) });
  const s = state.data;
  const why: Partial<Record<NonNullable<typeof s>, string>> = {
    unsupported: "This browser can't receive notifications." + (matchMedia("(pointer: coarse)").matches ? " On a phone, install Dayline to the home screen first." : ""),
    insecure: "Notifications need a secure (https) address. Open Dayline through its https address to turn them on.",
    denied: "Notifications are blocked for Dayline in this browser's site settings.",
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Notifications on this device</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {s && why[s] && <Alert variant="note">{why[s]}</Alert>}
        {(toggle.error || test.error) && <Alert variant="error">{((toggle.error ?? test.error) as Error).message}</Alert>}
        {(s === "on" || s === "off") && (
          <div className="flex items-center justify-between gap-3">
            <span id="push-on" className="text-sm font-semibold">Notify me on this device</span>
            <Switch aria-labelledby="push-on" checked={s === "on"} disabled={toggle.isPending} onCheckedChange={(on) => toggle.mutate(on)} />
          </div>
        )}
        {s === "on" && (
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={() => test.mutate()} disabled={test.isPending}>Send a test</Button>
            {test.data && <span className="text-sm text-ink-muted" role="status">{test.data.sent ? "Sent. It should arrive in a few seconds." : "Nothing was sent: this device has no subscription on the server."}</span>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const ACCESS: Record<string, { label: string; scopes: string[] }> = {
  full: { label: "Full access", scopes: ["rw"] },
  publish: { label: "Read, and post cards to the Inbox", scopes: ["publish"] },
  read: { label: "Read only", scopes: ["read"] },
};
const accessOf = (t: AgentToken) => t.grants?.length ? t.grants.join(", ") : t.scopes.includes("rw") ? "Full access" : t.scopes.includes("publish") ? "Read + post cards" : "Read only";

/**
 * Agent connections (FR-AC-4, FR-AX-1): your agent runtime, and other AI apps (Claude, Codex, an
 * automation) with their own token and access. Tokens are shown once, listed after, and revocable.
 */
function ConnectionsCard() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["tokens", ws.id], queryFn: () => api.tokens(ws.id) });
  const [kind, setKind] = useState<"runtime" | "external_client">("external_client");
  const [label, setLabel] = useState("");
  const [access, setAccess] = useState("publish");
  const [created, setCreated] = useState<{ token: string; mcp_url: string } | null>(null);
  const create = useMutation({
    mutationFn: () => api.createToken(ws.id, kind === "runtime" ? { label: label.trim() || "talon", actor_type: "runtime" } : { label: label.trim(), actor_type: "external_client", scopes: ACCESS[access]!.scopes }),
    onSuccess: (r) => { setCreated(r); setLabel(""); qc.invalidateQueries({ queryKey: ["tokens", ws.id] }); },
  });
  const revoke = useMutation({ mutationFn: (id: string) => api.revokeToken(ws.id, id), onSettled: () => qc.invalidateQueries({ queryKey: ["tokens", ws.id] }) });
  const validLabel = kind === "runtime" || /^[a-z0-9._-]{1,60}$/i.test(label.trim());
  return (
    <Card>
      <CardHeader>
        <CardTitle>Agent connections</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3.5">
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); if (validLabel) create.mutate(); }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-[12.5px] font-semibold text-ink-muted">Connect
              <select className="min-h-10 rounded-control border border-line bg-card px-2.5 text-sm font-normal text-ink" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                <option value="external_client">Another AI app</option>
                <option value="runtime">My agent (the runtime)</option>
              </select>
            </label>
            {kind === "external_client" ? (
              <label className="flex flex-col gap-1.5 text-[12.5px] font-semibold text-ink-muted">Access
                <select className="min-h-10 rounded-control border border-line bg-card px-2.5 text-sm font-normal text-ink" value={access} onChange={(e) => setAccess(e.target.value)}>
                  {Object.entries(ACCESS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                </select>
              </label>
            ) : null}
          </div>
          {kind === "external_client" && (
            <label className="flex flex-col gap-1.5 text-[12.5px] font-semibold text-ink-muted">Name
              <input className="min-h-10 rounded-control border border-line bg-card px-2.5 text-sm font-normal text-ink" placeholder="e.g. claude-code" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} aria-invalid={!!label && !validLabel} aria-describedby={label && !validLabel ? "token-label-err" : undefined} />
              {label && !validLabel && <span id="token-label-err" role="alert" className="font-normal text-danger-ink">Letters, numbers, dots, dashes and underscores only</span>}
            </label>
          )}
          <div><Button type="submit" variant="primary" disabled={create.isPending || !validLabel}>Create token</Button></div>
        </form>
        {(create.error || revoke.error) && <Alert variant="error">{((create.error ?? revoke.error) as Error).message}</Alert>}
        {created && (
          <>
            <Separator />
            <CopyRow label="MCP URL" value={created.mcp_url} />
            <CopyRow label="Authorization header" value={`Bearer ${created.token}`} secret />
            <Alert>Copy the token now. Dayline keeps only a hash, so it can't show it again.</Alert>
          </>
        )}
        {(list.data?.tokens?.length ?? 0) > 0 && (
          <>
            <Separator />
            <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Connections">
              {list.data!.tokens!.map((t) => (
                <li key={t.id} className="flex items-center justify-between gap-2 text-sm">
                  <span className="min-w-0 flex-1"><span className="font-semibold">{t.label}</span> <span className="text-ink-muted">· {t.actorType === "runtime" ? "your agent" : "AI app"} · {accessOf(t)} · {t.lastUsedAt ? `used ${relative(t.lastUsedAt)}` : "never used"}</span></span>
                  <ConfirmButton label="Revoke" align="end" disabled={revoke.isPending} question={<>Revoke “{t.label}”? It stops working at once.</>} onConfirm={() => revoke.mutate(t.id)} />
                </li>
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** One fact in a definition list (Agent and System cards). */
function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-[12.5px] font-semibold text-ink-muted">{label}</dt>
      <dd className="m-0 min-w-0 text-sm [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

const stateLabel: Record<string, string> = { up: "Connected", degraded: "Connected, with problems", down: "Unreachable" };
const hostOf = (u: string) => { try { return new URL(u).host; } catch { return u; } };

/** Pair a Talon on another machine (spec §8.1 remote): its one-time link, or the same values by hand. */
function PairForm({ onDone }: { onDone: () => void }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const [manual, setManual] = useState(false);
  const [link, setLink] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [fp, setFp] = useState("");
  const pair = useMutation({
    mutationFn: () => api.connectRuntime(ws.id, manual ? { mode: "manual", url: url.trim(), token: token.trim(), fingerprint: fp.trim() || undefined } : { mode: "pair", link: link.trim() }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["runtime", ws.id] }); qc.invalidateQueries({ queryKey: ["agent-profile", ws.id] }); qc.invalidateQueries({ queryKey: ["system-health", ws.id] }); onDone(); },
  });
  const ready = manual ? /^https?:\/\/.+/.test(url.trim()) && token.trim().length >= 16 : link.trim().length > 0;
  return (
    <form className="flex flex-col gap-3" aria-label="Pair a Talon" onSubmit={(e) => { e.preventDefault(); if (ready) pair.mutate(); }}>
      {manual ? (
        <>
          <Field label="Bridge address" htmlFor="pair-url"><Input id="pair-url" placeholder="https://laptop.tailnet.ts.net:19880" value={url} onChange={(e) => setUrl(e.target.value)} autoComplete="off" /></Field>
          <Field label="Token" htmlFor="pair-token"><Input id="pair-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" /></Field>
          <Field label="Certificate SHA-256 (https only)" htmlFor="pair-fp"><Input id="pair-fp" className="font-mono" placeholder="AB:CD:…" value={fp} onChange={(e) => setFp(e.target.value)} autoComplete="off" /></Field>
        </>
      ) : (
        <Field label="Pairing link from /mesh pair" htmlFor="pair-link">
          <Input id="pair-link" placeholder="https://…/pair?grant=…" value={link} onChange={(e) => setLink(e.target.value)} autoComplete="off" />
        </Field>
      )}
      {pair.error && <Alert variant="error">{(pair.error as Error).message}</Alert>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" disabled={!ready || pair.isPending}>{pair.isPending ? "Pairing…" : "Pair"}</Button>
        <Button type="button" variant="ghost" onClick={() => setManual((m) => !m)}>{manual ? "Use a pairing link" : "Enter the details instead"}</Button>
      </div>
    </form>
  );
}

/**
 * After pairing, the other half: Talon over there needs Dayline's address and a token to post cards back. The step is
 * right here instead of under Advanced → Agent connections.
 */
function PairedNext() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const create = useMutation({
    mutationFn: () => api.createToken(ws.id, { label: "talon", actor_type: "runtime" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["tokens", ws.id] }),
  });
  return (
    <div className="flex flex-col gap-3">
      {create.data ? (
        <>
          <CopyRow label="MCP URL for Talon" value={create.data.mcp_url} />
          <CopyRow label="Authorization header" value={`Bearer ${create.data.token}`} secret />
        </>
      ) : <div><Button variant="primary" disabled={create.isPending} onClick={() => create.mutate()}>{create.isPending ? "Creating…" : "Let Talon post to your Inbox"}</Button></div>}
      {create.error && <Alert variant="error">{(create.error as Error).message}</Alert>}
    </div>
  );
}

/** Your agent (FR-AG-1, FR-RT-2): what Dayline is connected to, how, and the way to change it. */
function AgentCard() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id), refetchInterval: 30_000 });
  const up = agentStatus(rt.data).usable;
  const profile = useQuery({ queryKey: ["agent-profile", ws.id], queryFn: () => api.agentProfile(ws.id), enabled: !!rt.data?.configured && up });
  const [pairing, setPairing] = useState(false);
  const [paired, setPaired] = useState(false);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["runtime", ws.id] }); qc.invalidateQueries({ queryKey: ["system-health", ws.id] }); };
  const test = useMutation({ mutationFn: () => api.testRuntime(ws.id), onSettled: refresh });
  const local = useMutation({ mutationFn: () => api.connectRuntime(ws.id, { mode: "local" }), onSuccess: () => { setPaired(false); refresh(); qc.invalidateQueries({ queryKey: ["agent-profile", ws.id] }); } });
  const r = rt.data;
  const c = r?.connection;
  const h = r?.health;
  const p = profile.data?.profile;
  const credential = !c?.credential ? "Not checked yet" : c.credential === "device" ? "Dayline's own" : c.credential === "shared" ? "Talon's shared token" : "None needed on this server";
  return (
    <Card>
      <CardHeader>
        <CardTitle>Your agent</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3.5">
        {rt.isLoading ? <p className="m-0 text-sm text-ink-muted">Checking…</p> : !r?.configured ? (
          null
        ) : (
          <>
            <div className="flex items-center gap-2 text-sm font-semibold" role="status">
              <StatusDot state={up ? "ok" : h?.state === "down" ? "bad" : "idle"} />
              {agentStatus(r).label}{up && p?.model ? <span className="font-normal text-ink-muted">· {p.model}</span> : null}
            </div>
            <details className="dash-advanced">
            <summary>Details</summary>
            <dl className="m-0 mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact label="Runtime">{p?.name && p.name !== "Talon" ? `Talon (${p.name})` : "Talon"}</Fact>
              <Fact label="Runs">{c?.mode === "paired" ? `On ${hostOf(c.baseUrl)}` : "On this server"}</Fact>
              {(p?.model || p?.backend) && <Fact label="Model">{[p.model, p.backend].filter(Boolean).join(" · ")}</Fact>}
              <Fact label="Credential">{credential}{c?.credential === "device" && c.deviceId && <span className="flex items-center gap-1 font-mono text-xs text-ink-faint" title={c.deviceId}>{c.deviceId.length > 24 ? `…${c.deviceId.slice(-8)}` : c.deviceId}<CopyButton size="sm" variant="ghost" content={c.deviceId} aria-label="Copy the device id" /></span>}</Fact>
              {c?.fingerprint && <Fact label="Certificate"><code className="font-mono text-[12.5px]" title={c.fingerprint}>{c.fingerprint.slice(0, 16)}…</code></Fact>}
              {h?.version && <Fact label="Bridge">{h.version}</Fact>}
            </dl>
            </details>
            {c?.refused && <Alert variant="error">Talon no longer accepts Dayline's credential. {c.mode === "paired" ? "Pair it again." : "Reconnect to start again."}</Alert>}
            {!c?.refused && h?.state !== "up" && h?.lastError && <Alert variant="note">{h.lastError}</Alert>}
            {/* What it offers, knows and did lives in the Agent panel in Chat; Settings keeps connecting and pairing. */}
            <Link to="/chat" search={{ agent: "overview" }} className="self-start text-[13px] font-semibold text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-current">Open Agent</Link>
            <StartsOnItsOwn />
          </>
        )}
        {paired && <PairedNext />}
        {(test.error || local.error) && <Alert variant="error">{((test.error ?? local.error) as Error).message}</Alert>}
        {pairing || (r && !r.configured && !r.canConnectLocal) ? <PairForm onDone={() => { setPairing(false); setPaired(true); }} /> : null}
        <div className="flex flex-wrap gap-2">
          {r?.configured && <Button size="sm" disabled={test.isPending} onClick={() => test.mutate()}>{test.isPending ? "Testing…" : "Test connection"}</Button>}
          {r?.canConnectLocal && (!r.configured || c?.mode === "paired" || c?.refused) && (
            <Button size="sm" disabled={local.isPending} onClick={() => local.mutate()}>{!r.configured ? "Connect your agent" : c?.mode === "paired" ? "Use the Talon on this server" : "Reconnect"}</Button>
          )}
          {!pairing && (r?.configured || r?.canConnectLocal) && <Button size="sm" variant="ghost" onClick={() => setPairing(true)}>{c?.mode === "paired" ? "Pair a different Talon" : "Pair a Talon elsewhere"}</Button>}
          {pairing && <Button size="sm" variant="ghost" onClick={() => setPairing(false)}>Cancel</Button>}
        </div>
      </CardContent>
    </Card>
  );
}

const compatLabel: Record<string, string> = { untested: "Not tested with this version yet", compatible: "Compatible", degraded: "Works, with gaps", incompatible: "Not compatible" };

/** One connected Google Calendar account: status, chosen calendars and disconnect. */
function CalendarAccountRow({ account, onReconnect, reconnecting }: { account: CalendarAccount; onReconnect: () => void; reconnecting: boolean }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const calendarsQ = useQuery({
    queryKey: ["integration-calendars", ws.id, account.id],
    enabled: account.status !== "reauth_required",
    queryFn: () => api.accountCalendars(ws.id, account.id),
  });
  const saveCalendars = useMutation({
    mutationFn: (calendars: string[]) => api.setAccountCalendars(ws.id, account.id, calendars),
    onSuccess: ({ account: updated }) => {
      qc.setQueryData<IntegrationsInfo>(["integrations", ws.id], (old) =>
        old ? { ...old, accounts: old.accounts.map((a) => (a.id === updated.id ? updated : a)) } : old,
      );
      qc.invalidateQueries({ queryKey: ["calendar", ws.id] });
    },
  });
  const disconnect = useMutation({
    mutationFn: () => api.disconnectIntegration(ws.id, account.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["integrations", ws.id] });
      qc.invalidateQueries({ queryKey: ["calendar", ws.id] });
    },
  });
  const list = calendarsQ.data?.calendars ?? [];
  const primaryId = list.find((c) => c.primary)?.id;
  const selectedIds = [...new Set(account.calendars.map((id) => (id === "primary" && primaryId ? primaryId : id)))];
  const isSelected = (id: string, primary: boolean) => selectedIds.includes(id) || (primary && account.calendars.includes("primary"));
  const selectedCount = list.filter((c) => isSelected(c.id, c.primary)).length;
  const toggle = (calId: string, checked: boolean) => {
    const next = checked ? [...new Set([...selectedIds, calId])] : selectedIds.filter((id) => id !== calId);
    if (next.length === 0) return;
    saveCalendars.mutate(next);
  };
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-3.5 first:border-t-0 first:pt-0">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]">{account.email ?? "Google account"}</span>
        <ConfirmButton label="Disconnect" align="end" disabled={disconnect.isPending}
          question="Disconnect Google Calendar? Dayline stops reading it; nothing in Google changes."
          onConfirm={() => disconnect.mutate()} />
      </div>
      {account.status === "reauth_required" && (
        <Alert variant="warn" className="flex-wrap items-center justify-between gap-2">
          <span>Google needs you to sign in again</span>
          <Button size="sm" variant="primary" disabled={reconnecting} onClick={onReconnect}>Reconnect</Button>
        </Alert>
      )}
      {account.status === "error" && (
        <Alert variant="error">{account.lastError || "Couldn't read this Google Calendar."}</Alert>
      )}
      {(saveCalendars.error || disconnect.error) && (
        <Alert variant="error">{((saveCalendars.error ?? disconnect.error) as Error).message}</Alert>
      )}
      {account.status !== "reauth_required" && (
        calendarsQ.isLoading ? (
          <p className="m-0 text-xs text-ink-muted">Loading calendars…</p>
        ) : calendarsQ.error && account.status === "ok" ? (
          <Alert variant="error">{(calendarsQ.error as Error).message}</Alert>
        ) : list.length > 0 ? (
          <div className="flex flex-col gap-2" role="group" aria-label={`Calendars for ${account.email ?? "Google account"}`}>
            <span className="text-[12.5px] font-semibold text-ink-muted">Calendars to read</span>
            {list.map((cal) => {
              const checked = isSelected(cal.id, cal.primary);
              const labelId = `cal-${account.id}-${cal.id}`;
              return (
                <div key={cal.id} className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <span id={labelId} className="text-sm [overflow-wrap:anywhere]">{cal.summary}</span>
                    {cal.primary && <span className="ml-1.5 text-xs text-ink-faint">Primary</span>}
                  </div>
                  <Switch
                    aria-labelledby={labelId}
                    checked={checked}
                    disabled={saveCalendars.isPending || (checked && selectedCount <= 1)}
                    onCheckedChange={(on) => toggle(cal.id, on)}
                  />
                </div>
              );
            })}
          </div>
        ) : null
      )}
    </div>
  );
}

/** Calendar integration (FR-IG-1, FR-IG-4): bring-your-own Google OAuth client, connect, choose calendars. */
function CalendarCard() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const search = useSearch({ from: "/settings" });
  const nav = useNavigate({ from: "/settings" });
  const [notice, setNotice] = useState<{ kind: "connected" } | { kind: "error"; reason: string } | null>(null);
  useEffect(() => {
    if (!search.calendar) return;
    setNotice(search.calendar === "connected" ? { kind: "connected" } : { kind: "error", reason: search.reason || "Couldn't connect Google Calendar." });
    void nav({ search: {}, replace: true });
  }, [search.calendar, search.reason, nav]);

  const integrations = useQuery({ queryKey: ["integrations", ws.id], queryFn: () => api.integrations(ws.id) });
  const [editingClient, setEditingClient] = useState(false);
  const [setting, setSetting] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const canManage = ws.role === "owner" || ws.role === "admin";

  const saveClient = useMutation({
    mutationFn: () => api.saveGoogleClient(ws.id, { client_id: clientId.trim(), client_secret: clientSecret.trim() }),
    onSuccess: (r) => {
      qc.setQueryData(["integrations", ws.id], r);
      setClientId("");
      setClientSecret("");
      setEditingClient(false);
    },
  });
  const start = useMutation({
    mutationFn: () => api.startGoogleOAuth(ws.id),
    onSuccess: (r) => { window.location.assign(r.redirectUrl); },
  });

  const data = integrations.data;
  const client = data?.client;
  const accounts = data?.accounts ?? [];
  const showForm = !!client && (!client.configured || editingClient);
  const canSave = clientId.trim().length > 0 && clientSecret.trim().length > 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Calendar</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3.5">
        {notice && (
          <Alert variant={notice.kind === "connected" ? "note" : "error"}>
            {notice.kind === "connected" ? "Google Calendar connected." : notice.reason}
          </Alert>
        )}
        {integrations.error ? (
          <Alert variant="error">{(integrations.error as Error).message}</Alert>
        ) : !client ? (
          <p className="m-0 text-sm text-ink-muted">Checking…</p>
        ) : showForm ? (
          canManage ? !client.configured && !setting ? (
            <div><Button variant="primary" onClick={() => setSetting(true)}>Connect Google Calendar</Button></div>
          ) : (
            <>
              <CopyRow label="Authorized redirect URI" value={client.redirectUri} />
              <form
                className="flex flex-col gap-3"
                aria-label="Google Cloud OAuth client"
                onSubmit={(e) => { e.preventDefault(); if (canSave) saveClient.mutate(); }}
              >
                <Field label="Client ID" htmlFor="gcal-client-id" hint={<a href="https://github.com/Revenue-Architect/dayline/blob/main/docs/ops/google-calendar.md" target="_blank" rel="noreferrer" className="underline underline-offset-2">How to create the client</a>}>
                  <Input id="gcal-client-id" placeholder="….apps.googleusercontent.com" value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" />
                </Field>
                <Field label="Client secret" htmlFor="gcal-client-secret">
                  <Input id="gcal-client-secret" type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} autoComplete="off" />
                </Field>
                {saveClient.error && <Alert variant="error">{(saveClient.error as Error).message}</Alert>}
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" variant="primary" disabled={!canSave || saveClient.isPending}>{saveClient.isPending ? "Saving…" : "Save client"}</Button>
                  {editingClient && client.configured && (
                    <Button type="button" variant="ghost" onClick={() => { setEditingClient(false); setClientId(""); setClientSecret(""); }}>Cancel</Button>
                  )}
                </div>
              </form>
            </>
          ) : (
            <Alert variant="note">An owner or admin connects Google Calendar.</Alert>
          )
        ) : (
          <>
            {accounts.length > 0 && (
              <>
                <div className="flex flex-col gap-3.5">
                  {accounts.map((a) => (
                    <CalendarAccountRow key={a.id} account={a} onReconnect={() => start.mutate()} reconnecting={start.isPending} />
                  ))}
                </div>
                <Separator />
              </>
            )}
            {start.error && <Alert variant="error">{(start.error as Error).message}</Alert>}
            <div className="flex flex-wrap items-center gap-2">
              {accounts.length === 0 && (
                <Button variant="primary" disabled={start.isPending} onClick={() => start.mutate()}>
                  {start.isPending ? "Connecting…" : "Connect Google Calendar"}
                </Button>
              )}
              {canManage && (
                <Button size="sm" variant="ghost" onClick={() => { setClientId(client.clientId ?? ""); setClientSecret(""); setEditingClient(true); }}>
                  Change client
                </Button>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Integrations through Composio (ADR-063): the owner's Composio key, then any app connected on Composio's own page.
 * Connected apps are usable by the agent at once; what changes them comes back as an approval card.
 */
function IntegrationsCard() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const search = useSearch({ from: "/settings" });
  const nav = useNavigate({ from: "/settings" });
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  // Back from Composio's page: the address only says which app was tried; success is said once Composio lists it as active.
  const [returned, setReturned] = useState<{ slug: string; at: number } | null>(null);
  useEffect(() => {
    if (!search.integration) return;
    setReturned({ slug: search.integration, at: Date.now() });
    void qc.invalidateQueries({ queryKey: ["composio", ws.id] });
    void nav({ search: {}, replace: true });
  }, [search.integration, nav, qc, ws.id]);
  const canManage = ws.role === "owner" || ws.role === "admin";
  const status = useQuery({ queryKey: ["composio", ws.id], queryFn: () => api.composio(ws.id) });
  const [key, setKey] = useState("");
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => { const t = setTimeout(() => setTerm(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const configured = !!status.data?.configured;
  const toolkits = useQuery({ queryKey: ["composio-toolkits", ws.id, term], queryFn: () => api.composioToolkits(ws.id, term), enabled: configured && canManage, staleTime: 5 * 60_000 });
  const saveKey = useMutation({ mutationFn: () => api.saveComposioKey(ws.id, key.trim()), onSuccess: (r) => { qc.setQueryData(["composio", ws.id], r); setKey(""); } });
  const removeKey = useMutation({ mutationFn: () => api.removeComposioKey(ws.id), onSuccess: (r) => qc.setQueryData(["composio", ws.id], r) });
  const connect = useMutation({ mutationFn: (toolkit: string) => api.connectComposio(ws.id, toolkit), onSuccess: (r) => window.location.assign(r.redirectUrl) });
  const disconnect = useMutation({ mutationFn: (id: string) => api.disconnectComposio(ws.id, id), onSettled: () => qc.invalidateQueries({ queryKey: ["composio", ws.id] }) });
  useEffect(() => {
    if (!returned || !status.data || status.dataUpdatedAt < returned.at) return;
    const app = returned.slug.charAt(0).toUpperCase() + returned.slug.slice(1);
    const ok = status.data.accounts.some((a) => a.toolkit.toLowerCase() === returned.slug.toLowerCase() && a.status === "ACTIVE");
    setNotice(ok ? { ok: true, text: `${app} connected.` } : { ok: false, text: `${app} isn't connected. Try Connect again.` });
    setReturned(null);
  }, [returned, status.data, status.dataUpdatedAt]);
  const accounts = status.data?.accounts ?? [];
  const connected = new Set(accounts.filter((a) => a.status === "ACTIVE").map((a) => a.toolkit.toLowerCase()));
  const names = new Map((toolkits.data?.toolkits ?? []).map((t) => [t.slug.toLowerCase(), t.name]));
  const appName = (slug: string) => names.get(slug.toLowerCase()) ?? slug.charAt(0).toUpperCase() + slug.slice(1);
  const err = saveKey.error ?? removeKey.error ?? connect.error ?? disconnect.error ?? status.error ?? toolkits.error;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Integrations</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3.5">
        {notice && <Alert variant={notice.ok ? "note" : "error"}>{notice.text}</Alert>}
        {status.data?.error && <Alert variant="error">{status.data.error}</Alert>}
        {err && <Alert variant="error">{(err as Error).message}</Alert>}
        {!status.data ? (
          <p className="m-0 text-sm text-ink-muted">Checking…</p>
        ) : !configured ? (
          canManage ? !adding ? (
            <div><Button variant="primary" onClick={() => setAdding(true)}>Connect apps</Button></div>
          ) : (
            <form className="flex flex-col gap-3" aria-label="Composio API key" onSubmit={(e) => { e.preventDefault(); if (key.trim()) saveKey.mutate(); }}>
              <Field label="Composio API key" htmlFor="composio-key" hint={<a href="https://platform.composio.dev" target="_blank" rel="noreferrer" className="underline underline-offset-2">Get a key from Composio</a>}>
                <Input id="composio-key" type="password" autoComplete="off" autoFocus value={key} onChange={(e) => setKey(e.target.value)} />
              </Field>
              <div><Button type="submit" variant="primary" disabled={!key.trim() || saveKey.isPending}>{saveKey.isPending ? "Checking…" : "Save key"}</Button></div>
            </form>
          ) : (
            <Alert variant="note">Ask a workspace owner or admin to add a Composio key.</Alert>
          )
        ) : (
          <>
            {accounts.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Connected apps">
                {accounts.map((a) => (
                  <li key={a.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="min-w-0 flex-1 truncate"><span className="font-semibold">{appName(a.toolkit)}</span>{a.alias ? <span className="text-ink-muted"> · {a.alias}</span> : <span className="font-mono text-xs text-ink-muted"> · {a.id}</span>}</span>
                    {a.status === "ACTIVE" ? <StatusPill role="ok">Connected</StatusPill>
                      : canManage ? <Button size="sm" variant="primary" disabled={connect.isPending} onClick={() => connect.mutate(a.toolkit)}>Reconnect</Button>
                      : <StatusPill role="warn">Needs reconnecting</StatusPill>}
                    {canManage && <ConfirmButton label="Disconnect" align="end" disabled={disconnect.isPending} question={<>Disconnect {appName(a.toolkit)}? Your agent stops using it.</>} onConfirm={() => disconnect.mutate(a.id)} />}
                  </li>
                ))}
              </ul>
            )}
            {canManage && (
              <>
                {accounts.length > 0 && <Separator />}
                <Input aria-label="Find an app" placeholder="Find an app: Gmail, Slack, Notion…" value={q} onChange={(e) => setQ(e.target.value)} />
                <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2" aria-label="Apps to connect">
                  {(toolkits.data?.toolkits ?? []).map((t) => (
                    <li key={t.slug} className="flex min-h-11 items-center gap-2.5 rounded-control bg-panel-sunk py-1.5 pr-1.5 pl-3.5">
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold">{t.name}</span>
                      {connected.has(t.slug.toLowerCase())
                        ? <StatusPill role="ok">Connected</StatusPill>
                        : <Button size="sm" variant="ghost" disabled={connect.isPending} onClick={() => connect.mutate(t.slug)}>{connect.isPending && connect.variables === t.slug ? "Opening…" : "Connect"}</Button>}
                    </li>
                  ))}
                </ul>
                <div><ConfirmButton label="Remove Composio key" disabled={removeKey.isPending} question="Remove the Composio key? Your agent stops using connected apps until you add one again." onConfirm={() => removeKey.mutate()} /></div>
              </>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** System health (FR-OP-1): what is running, for whoever looks after this server. */
const WEEKDAYS = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [7, "Sun"]] as const;

/**
 * Working hours (spec 2026-12-01 §3.3): the days and the window free time is found in and each day's load is read
 * against. Saved as soon as it changes; the calendar shades what is outside it.
 */
function WorkingHoursRow() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const [hours, setHours] = useState(ws.workingHours ?? DEFAULT_HOURS);
  const save = useMutation({
    mutationFn: (h: typeof hours) => api.op(ws.id, "workspace_hours_set", h),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });
  const change = (h: typeof hours) => { setHours(h); if (h.days.length && h.end > h.start) save.mutate(h); };
  return (
    <div className="flex flex-col gap-2 sm:col-span-2">
      <span className="text-[12.5px] font-semibold text-ink-muted" id="hours-label">Working hours</span>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-labelledby="hours-label">
        {WEEKDAYS.map(([d, label]) => {
          const on = hours.days.includes(d);
          return (
            <button key={d} type="button" aria-pressed={on} onClick={() => change({ ...hours, days: on ? hours.days.filter((x) => x !== d) : [...hours.days, d].sort((a, b) => a - b) })}
              className={on ? "h-8 rounded-full bg-ink px-3 text-[12.5px] font-semibold text-on-primary" : "h-8 rounded-full bg-panel-sunk px-3 text-[12.5px] font-semibold text-ink-muted hover:text-ink"}>
              {label}
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-2">
        <Input type="time" aria-label="Start of the working day" className="w-32" value={hours.start} step={900} onChange={(e) => e.target.value && change({ ...hours, start: e.target.value })} />
        <span className="text-sm text-ink-muted">to</span>
        <Input type="time" aria-label="End of the working day" className="w-32" value={hours.end} step={900} onChange={(e) => e.target.value && change({ ...hours, end: e.target.value })} />
      </div>
      {!hours.days.length && <span className="text-xs text-ink-muted">Pick at least one day.</span>}
      {hours.end <= hours.start && <span className="text-xs text-ink-muted">The day ends after it starts.</span>}
      {save.error && <Alert variant="error">{(save.error as Error).message}</Alert>}
    </div>
  );
}

function SystemCard() {
  const { ws } = useSession();
  const s = useQuery({ queryKey: ["system-health", ws.id], queryFn: () => api.systemHealth(ws.id), refetchInterval: 60_000 });
  const d = s.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle>System health</CardTitle>
      </CardHeader>
      <CardContent>
        {s.error ? <Alert variant="error">{(s.error as Error).message}</Alert> : !d ? <p className="m-0 text-sm text-ink-muted">Checking…</p> : (
          <>
          <details className="sys-details">
          <summary>Dayline {d.version}{d.runtime ? ` · agent ${(stateLabel[d.runtime.health?.state ?? ""] ?? d.runtime.status).toLowerCase()}` : ""} <span className="text-ink-faint">· details</span></summary>
          <dl className="m-0 mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
            <Fact label="Dayline">{d.version}</Fact>
            <Fact label="Database">{d.migrations.count} migrations{d.migrations.latest ? ` · ${d.migrations.latest.replace(/\.sql$/, "")}` : ""}</Fact>
            <Fact label="Agent runtime">{d.runtime ? `${d.runtime.label} · ${stateLabel[d.runtime.health?.state ?? ""] ?? d.runtime.status}` : "None connected"}</Fact>
            {d.runtime && <Fact label="Compatibility">{compatLabel[d.runtime.compatibility] ?? d.runtime.compatibility}{d.runtime.bridge_protocol ? ` · bridge v${d.runtime.bridge_protocol}` : ""}</Fact>}
          </dl>
          </details>
          {d.runtime?.last_error && <div className="mt-3"><Fact label="Last error">{d.runtime.last_error}</Fact></div>}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * MCP Apps (ADR-042): MCP servers whose widgets your agent can place in cards, chat and dashboards. Dayline
 * connects to each as its client; widgets run sandboxed and can call only their own server.
 */
function McpAppsCard() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["mcp-apps", ws.id], queryFn: () => api.mcpApps(ws.id) });
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const add = useMutation({
    mutationFn: () => api.addMcpApp(ws.id, { label: label.trim(), url: url.trim(), token: token.trim() || undefined }),
    onSuccess: () => { setLabel(""); setUrl(""); setToken(""); void qc.invalidateQueries({ queryKey: ["mcp-apps", ws.id] }); },
  });
  const remove = useMutation({ mutationFn: (id: string) => api.removeMcpApp(ws.id, id), onSettled: () => qc.invalidateQueries({ queryKey: ["mcp-apps", ws.id] }) });
  const servers = list.data?.servers ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>MCP Apps</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3.5">
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" htmlFor="mcpapp-label"><Input id="mcpapp-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="e.g. Charts" required /></Field>
            <Field label="MCP URL" htmlFor="mcpapp-url"><Input id="mcpapp-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/mcp" required /></Field>
          </div>
          <Field label="Token (if it needs one)" htmlFor="mcpapp-token"><Input id="mcpapp-token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} /></Field>
          <div><Button type="submit" variant="primary" disabled={add.isPending || !label.trim() || !url.trim()}>{add.isPending ? "Checking…" : "Add server"}</Button></div>
        </form>
        {(add.error || remove.error || list.error) && <Alert variant="error">{((add.error ?? remove.error ?? list.error) as Error).message}</Alert>}
        {servers.length > 0 && (
          <>
            <Separator />
            <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="MCP app servers">
              {servers.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-2 text-sm">
                  <span className="min-w-0 flex-1"><span className="font-semibold">{s.label}</span> <span className="break-all text-ink-muted">· {s.url}{s.hasToken ? " · token saved" : ""}</span></span>
                  <ConfirmButton label="Remove" align="end" disabled={remove.isPending} question={<>Remove “{s.label}”? Its widgets stop showing.</>} onConfirm={() => remove.mutate(s.id)} />
                </li>
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}

const THEMES = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

/** Appearance (dark mode plan 2026-11-29): per browser; Dark reveals itself from the option pressed (KaizenOS). */
function AppearanceCard() {
  const { pref } = useTheme();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Appearance</CardTitle>
      </CardHeader>
      <CardContent>
        <SegmentedTabs<ThemePref> label="Theme" idPrefix="theme" value={pref} onChange={setThemePref} items={THEMES} className="self-start" />
      </CardContent>
    </Card>
  );
}

/** The owner's password: the current one, then the new one; other signed-in browsers are signed out. */
function PasswordForm({ onDone }: { onDone: () => void }) {
  const [current, setCurrent] = useState(""); const [next, setNext] = useState("");
  const save = useMutation({
    mutationFn: () => api.changePassword(current, next),
    onSuccess: () => { toast("Password changed"); onDone(); },
  });
  const err = save.error instanceof ApiError && save.error.status < 500
    ? (save.error.code === "INVALID_PASSWORD" ? "That's not your current password." : save.error.message)
    : save.error ? "Dayline isn't reachable right now." : null;
  return (
    <form className="flex flex-col gap-3 sm:col-span-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Current password" htmlFor="pw-current"><Input id="pw-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required autoFocus /></Field>
        <Field label="New password" htmlFor="pw-new"><Input id="pw-new" type="password" autoComplete="new-password" minLength={10} placeholder="10+ characters" value={next} onChange={(e) => setNext(e.target.value)} required /></Field>
      </div>
      {err && <Alert variant="error">{err}</Alert>}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={save.isPending}>{save.isPending ? "Saving…" : "Change password"}</Button>
        <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>
      </div>
    </form>
  );
}

export function SettingsScreen() {
  const { ws, me } = useSession();
  const { on } = useModules();
  const qc = useQueryClient();
  const signOut = useMutation({ mutationFn: api.signOut, onSettled: () => { qc.clear(); window.location.assign("/"); } });
  const [pwOpen, setPwOpen] = useState(false);
  return (
    <>
      <header className="page-head"><h1>Settings</h1></header>
      <div className="page-body">
        <div className="flex max-w-[720px] flex-col gap-4">
          <AgentCard />
          {on("integrations") && <IntegrationsCard />}
          {on("calendar") && <CalendarCard />}
          <NotificationsCard />
          <ModulesCard />
          <AppearanceCard />
          <Card>
            <CardHeader>
              <CardTitle>Workspace</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3 sm:grid-cols-2">
              <CopyRow label="Name" value={ws.name} copy={false} />
              <CopyRow label="Timezone" value={ws.timezone} copy={false} />
              <WorkingHoursRow />
              <CopyRow label="Signed in as" value={me.user.email} copy={false} />
              {pwOpen ? <PasswordForm onDone={() => setPwOpen(false)} /> : (
                <div className="flex gap-2 sm:col-span-2">
                  <Button variant="ghost" onClick={() => setPwOpen(true)}>Change password</Button>
                  <Button variant="ghost" disabled={signOut.isPending} onClick={() => signOut.mutate()}>Sign out</Button>
                </div>
              )}
            </CardContent>
          </Card>
          {/* For whoever runs the server or wires other AI apps in: out of the way until opened. */}
          <details className="dash-advanced">
            <summary className="py-2">Advanced</summary>
            <div className="mt-3 flex flex-col gap-4">
              <ConnectionsCard />
              {on("apps") && <McpAppsCard />}
              <SystemCard />
            </div>
          </details>
        </div>
      </div>
    </>
  );
}
