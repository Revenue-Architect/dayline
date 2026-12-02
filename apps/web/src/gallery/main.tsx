/**
 * Dev-only catalog of the design system (`/ui.html` on the Vite dev server; not part of the
 * production build). Every primitive in @dayline/ui, in its states, on the real tokens: the place to
 * review a component before it reaches a screen, and what the Playwright morph checks drive.
 */
import { Attention, Meter, Ring, Split, Stat, Stats } from "../components/Widgets";
import { StrictMode, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AlarmClock, Check, ChevronDown, Wrench } from "lucide-react";
import {
  Alert, Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, CopyButton, EmptyState, Field, Input, Kbd,
  MenuItem, MenuLabel, MorphButton, MorphPopover, SectionTitle, SegmentedTabs, Separator, Skeleton, StatusDot, SwipeRow, Switch,
  Textarea, Toaster, buttonVariants, chipClass, listCardClass, toast, useGrowFrom,
  Avatar, DayGrid, DigitRise, NowLine, PhaseTrack, StageBar, StageStepper,
} from "@dayline/ui";
import "@dayline/ui/styles.css";
import "../styles.css";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3" aria-label={title}>
      <SectionTitle>{title}</SectionTitle>
      <div className="flex flex-wrap items-start gap-3">{children}</div>
    </section>
  );
}

function Gallery() {
  const [tab, setTab] = useState<"needs_me" | "ready" | "all">("needs_me");
  const [snooze, setSnooze] = useState(false);
  const [state, setState] = useState<"idle" | "working">("idle");
  const [rows, setRows] = useState(["Reply to Maya about the quote", "Prep: Acme Q4 review at 2:00"]);
  const [panel, setPanel] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const grow = useGrowFrom<HTMLDivElement>(panel, () => opener.current);
  const [stage, setStage] = useState<"lead" | "qualified" | "proposal" | "negotiation" | "won">("proposal");
  const [count, setCount] = useState(14);
  const [dark, setDark] = useState(false);
  const flip = () => setDark((d) => { document.documentElement.dataset.theme = d ? "light" : "dark"; return !d; });

  return (
    <div className="min-h-full bg-shell p-2.5">
      <main className="mx-auto flex max-w-[960px] flex-col gap-8 rounded-panel bg-panel px-7 py-6">
        <header>
          <h1 className="text-[21px] font-[650] tracking-[-0.02em]">Dayline UI</h1>
          <p className="text-[13px] text-ink-faint">Every primitive in @dayline/ui, on the real tokens. Dev only.</p>
          <Button size="sm" className="mt-2" onClick={flip} aria-pressed={dark}>{dark ? "Show Light" : "Show Dark"}</Button>
        </header>

        <Section title="Buttons">
          <Button variant="primary">Approve<Kbd>A</Kbd></Button>
          <Button>Secondary</Button>
          <Button variant="ghost">Dismiss<Kbd>D</Kbd></Button>
          <Button variant="brand">Brand</Button>
          <Button disabled>Disabled</Button>
          <Button size="sm">Small</Button>
          <Button size="icon" aria-label="Done"><Check size={15} /></Button>
          <MorphButton className={buttonVariants({ variant: "primary" })} data-variant="primary" state={state} aria-busy={state === "working" || undefined}
            labels={{ idle: <>Approve &amp; run<Kbd>A</Kbd></>, working: "Working…" }}
            onClick={() => { setState("working"); setTimeout(() => setState("idle"), 1600); }} data-testid="morph-button" />
        </Section>

        <Section title="Popover (one card per surface)">
          <MorphPopover open={snooze} onOpenChange={setSnooze} panelWidth={248} panelLabel="Snooze until" panelId="gallery-snooze"
            triggerProps={{ className: buttonVariants() }}
            trigger={<><AlarmClock size={15} aria-hidden />Snooze<ChevronDown size={14} aria-hidden className="-ml-0.5 text-ink-faint" /></>}>
            <MenuLabel>Snooze until</MenuLabel>
            <MenuItem hint={<Kbd>S</Kbd>} onClick={() => setSnooze(false)}>In 3 hours</MenuItem>
            <MenuItem hint="Sat 8:00 AM" onClick={() => setSnooze(false)}>Tomorrow morning</MenuItem>
            <MenuItem hint="Mon 8:00 AM" onClick={() => setSnooze(false)}>Next week</MenuItem>
          </MorphPopover>
        </Section>

        <Section title="Segmented tabs">
          <SegmentedTabs label="Example views" idPrefix="g-tab" panelId="g-tab-panel" value={tab} onChange={setTab} items={[{ value: "needs_me", label: "Needs me" }, { value: "ready", label: "Ready" }, { value: "all", label: "All open" }]} />
          <p id="g-tab-panel" role="tabpanel" aria-labelledby={`g-tab-${tab}`} className="text-[13px] text-ink-muted">Showing: {tab}</p>
        </Section>

        <Section title="Badges and status">
          <Badge>Briefing</Badge><Badge variant="urgent">Urgent</Badge><Badge variant="high">High</Badge><Badge variant="warn">Check outcome</Badge><Badge variant="brand">New</Badge>
          <span className="flex items-center gap-2 text-[13px] text-ink-muted"><StatusDot state="ok" /> Live</span>
          <span className="flex items-center gap-2 text-[13px] text-ink-muted"><StatusDot state="bad" /> Reconnecting</span>
          <span className={chipClass()}><Wrench size={11} /> calendar · list_events</span><span className={chipClass({ failed: true })}><Wrench size={11} /> gmail · send</span>
        </Section>

        <Section title="Dashboard widgets (Stat, Split, Attention, Meter, Ring)">
          <div className="flex w-full flex-col gap-4">
            <Stats>
              <Stat label="Outstanding" value="4200.00" currency="USD" tone="danger" context="2 overdue · $1,400.00" />
              <Stat label="In this month" value="9800.00" currency="USD" tone="ok" context="Payments received" />
              <Stat label="Open deals" value={14} tone="info" context="In the pipeline now" />
              <Stat label="No next step" value={3} tone="warn" context="Open deals with nothing planned" />
            </Stats>
            <Split title="Projects by health" parts={[{ label: "On track", count: 6, tone: "ok" }, { label: "At risk", count: 2, tone: "warn" }, { label: "Off track", count: 1, tone: "danger" }]} />
            <Split title="Open deals by stage" parts={[{ label: "Lead", count: 5 }, { label: "Qualified", count: 4 }, { label: "Proposal", count: 3 }, { label: "Negotiation", count: 2 }]} />
            <Attention items={[{ title: "Acme renewal", reason: "Acme · closes 12 Dec", value: "$12,000.00", tone: "info", href: "#" }, { title: "Invoice KZN-014", reason: "9 days overdue", value: "$1,400.00", tone: "danger" }]} />
            <div className="flex items-center gap-5"><div className="flex-1"><Meter label="Paid" value={400} max={1200} /></div><Ring label="Tasks done" value={3} max={4} /><Ring label="Milestones" value={4} max={4} /></div>
          </div>
        </Section>

        <Section title="Identity kit (lead tile, now line, ink ramp, stepper, avatars, day grid, rising digits)">
          <div className="flex w-full flex-col gap-5">
            <Stats lead>
              <Stat label="Open value" value="101400.00" currency="USD" context="Across open deals" />
              <Stat label="Open deals" value={count} context="In the pipeline now" />
              <Stat label="Won this month" value={2} tone="ok" context="Closed and won" />
              <Stat label="No next step" value={3} tone="warn" context="Open deals with nothing planned" />
            </Stats>
            <Button size="sm" className="self-start" onClick={() => setCount((c) => c + 1)}>Add a deal (digits rise)</Button>
            <StageBar title="Open deals by stage" stages={[{ label: "Lead", count: 5, value: 12000, detail: "$12,000.00" }, { label: "Qualified", count: 4, value: 26000, detail: "$26,000.00" }, { label: "Proposal", count: 3, value: 48000, detail: "$48,000.00" }, { label: "Negotiation", count: 2, value: 15400, detail: "$15,400.00" }]} />
            <PhaseTrack today="2026-12-01" marks={[{ label: "Target", date: "2026-12-18" }]}
              phases={[{ label: "Discovery", state: "done", start: "2026-11-02", end: "2026-11-13" }, { label: "Design", state: "done", start: "2026-11-13", end: "2026-11-24" }, { label: "Build", state: "current", start: "2026-11-24", end: "2026-12-11" }, { label: "Launch", state: "upcoming", start: "2026-12-11", end: "2026-12-18" }]} />
            <PhaseTrack today="2026-12-01" late="Build was due 27 Nov 2026"
              phases={[{ label: "Design", state: "done", start: "2026-11-02", end: "2026-11-16" }, { label: "Build", state: "current", start: "2026-11-16", end: "2026-11-27" }, { label: "Launch", state: "upcoming", start: "2026-11-27", end: "2026-12-04" }]} />
            <StageStepper label="Deal stage" value={stage} onChange={setStage}
              stages={[{ value: "lead", label: "Lead" }, { value: "qualified", label: "Qualified" }, { value: "proposal", label: "Proposal" }, { value: "negotiation", label: "Negotiation" }, { value: "won", label: "Won" }]} />
            <div className="flex items-center gap-2">
              {["Dana Whitfield", "Raj Patel", "Maya Chen", "Alex Romero", "Priya Nair"].map((n) => <Avatar key={n} name={n} />)}
              {["Dana Whitfield", "Raj Patel"].map((n) => <Avatar key={n + "-s"} name={n} size={20} />)}
            </div>
            <div className="relative h-10 rounded-[10px] bg-panel-sunk"><NowLine at={62} dot /></div>
            <DayGrid><EmptyState>No deals yet.</EmptyState></DayGrid>
            <span className="dl-num"><DigitRise id="gallery-digits" value={"$" + (count * 7241).toLocaleString("en-US")} /></span>
          </div>
        </Section>

        <Section title="Banners">
          <Alert>The agent didn't confirm whether this was done.</Alert>
          <Alert variant="error">Couldn't load the Inbox.</Alert>
          <Alert variant="note">Copy the token now; Dayline keeps only a hash.</Alert>
        </Section>

        <Section title="List rows and swipe (drag sideways on a touch screen)">
          <div className="flex w-full max-w-[420px] flex-col gap-2">
            {rows.map((r) => (
              <SwipeRow key={r} onSwipe={(d) => { setRows((x) => x.filter((y) => y !== r)); toast(d === "right" ? "Approved" : "Snoozed for 3 hours", { duration: 5000, action: { label: "Undo", onClick: () => setRows((x) => [...x, r]) } }); }}
                right={{ label: "Approve", icon: <Check size={16} />, className: "bg-ink" }} left={{ label: "Snooze 3h", icon: <AlarmClock size={16} />, className: "bg-ink-muted" }}>
                <button className={listCardClass()}>
                  <span className="row-span-2 grid size-7 place-items-center rounded-lg bg-panel-sunk text-ink-muted"><Check size={15} /></span>
                  <span className="truncate font-semibold">{r}</span><span className="text-xs text-ink-faint">2h</span>
                  <span className="col-start-2 col-end-4 text-[12.5px] text-ink-faint">Draft · waiting on you</span>
                </button>
              </SwipeRow>
            ))}
            <Button onClick={() => toast("Snoozed for 3 hours", { duration: 5000, action: { label: "Undo", onClick: () => {} } })}>Show an undo toast</Button>
          </div>
        </Section>

        <Section title="Panel that grows from its button (Assistant drawer)">
          <div className="relative h-[220px] w-full rounded-card border border-dashed border-line-strong">
            <Button ref={opener} className="absolute top-3 left-3" aria-pressed={panel} onClick={() => setPanel((p) => !p)} data-testid="grow-trigger">Assistant</Button>
            {grow.mounted && <div ref={grow.ref} data-testid="grow-panel" className="absolute top-3 right-3 bottom-3 w-[min(280px,50%)] rounded-panel bg-card p-4 shadow-lift">Assistant panel</div>}
          </div>
        </Section>

        <Section title="Forms (Watermelon registry primitives)">
          <Card className="w-full max-w-[460px]">
            <CardHeader><CardTitle>Agent connection</CardTitle><CardDescription>Card, field, input, textarea, switch, separator, copy.</CardDescription></CardHeader>
            <CardContent className="flex flex-col gap-3.5">
              <Field label="Label" htmlFor="g-in" hint="A hint under the field."><Input id="g-in" placeholder="Placeholder" /></Field>
              <Field label="Draft" htmlFor="g-ta"><Textarea id="g-ta" defaultValue={"Hi Maya,\n\nYes, the quote includes B2B setup."} /></Field>
              <Separator />
              <label className="flex items-center justify-between text-sm">Notify me <Switch defaultChecked /></label>
              <div className="flex items-center gap-2 rounded-control bg-panel-sunk py-1.5 pr-1.5 pl-3"><code className="flex-1 truncate font-mono text-[12.5px]">http://127.0.0.1:4400/mcp</code><CopyButton content="http://127.0.0.1:4400/mcp" variant="ghost" size="sm" aria-label="Copy URL" /></div>
            </CardContent>
          </Card>
          <div className="flex w-full max-w-[300px] flex-col gap-2"><Skeleton className="h-4 w-3/4" /><Skeleton className="h-4 w-1/2" /><Skeleton className="h-16" /></div>
        </Section>

        <Section title="Empty state">
          <EmptyState className="w-full">Nothing needs you right now.</EmptyState>
        </Section>
      </main>
      <Toaster />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Gallery /></StrictMode>);
