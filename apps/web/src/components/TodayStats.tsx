import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { FolderKanban, Handshake, Receipt } from "lucide-react";
import { api } from "../lib/api";
import { useModules } from "../lib/modules";
import { useSession } from "../lib/session";
import { Stat, Stats, money } from "./Widgets";

/**
 * Today's one row of numbers that need a look (founder, 2026-11-30, Q9; spec §7): overdue invoices, deals with no
 * next step, projects at risk. Each only when its module is on and its number is above zero; with nothing to show
 * the row is absent, so a quiet day stays calm. Each opens its page. Glyphs carry the module tint.
 */
export function TodayStats() {
  const { ws } = useSession();
  const { on } = useModules();
  const router = useRouter();
  const fin = useQuery({ queryKey: ["finance", ws.id, "summary"], enabled: on("finance"), queryFn: () => api.op(ws.id, "finance_summary", {}) });
  const pipe = useQuery({ queryKey: ["crm", ws.id, "pipeline-currency"], enabled: on("crm"), queryFn: () => api.op(ws.id, "crm_pipeline", {}), staleTime: 60_000 });
  const projects = useQuery({ queryKey: ["projects", ws.id, "today-risk"], enabled: on("projects"), queryFn: () => api.op(ws.id, "projects_list", {}) });

  const overdue = on("finance") ? fin.data?.overdueCount ?? 0 : 0;
  const overdueAmounts = (fin.data?.currencies ?? []).filter((c) => c.overdue.amountValue > 0).map((c) => money(c.overdue.amount, c.currency)).join(" · ");
  const noStep = on("crm") ? pipe.data?.noNextStepCount ?? 0 : 0;
  const atRisk = on("projects") ? (projects.data?.items ?? []).filter((p) => (p.status === "active" || p.status === "planned") && (p.signal.level === "at_risk" || p.signal.level === "off_track")).length : 0;
  if (!overdue && !noStep && !atRisk) return null;
  const open = (href: string) => router.history.push(href);
  return (
    <section aria-label="Needs a look">
      <Stats>
        {overdue > 0 && <Stat label="Overdue invoices" value={overdue} context={overdueAmounts} tone="danger" href="/finance" onOpen={open} icon={<Receipt size={13} aria-hidden data-mod="finance" className="mod-glyph" />} />}
        {noStep > 0 && <Stat label="No next step" value={noStep} context={noStep === 1 ? "An open deal with nothing planned" : "Open deals with nothing planned"} tone="warn" href="/crm" onOpen={open} icon={<Handshake size={13} aria-hidden data-mod="crm" className="mod-glyph" />} />}
        {atRisk > 0 && <Stat label="Projects at risk" value={atRisk} context="At risk or off track" tone="warn" href="/projects" onOpen={open} icon={<FolderKanban size={13} aria-hidden data-mod="projects" className="mod-glyph" />} />}
      </Stats>
    </section>
  );
}
