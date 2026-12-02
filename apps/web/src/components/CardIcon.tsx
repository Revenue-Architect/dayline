import { FileText, PenLine, ShieldCheck, Reply, Handshake, BarChart3, AlertTriangle } from "lucide-react";
import type { Card } from "@dayline/contracts";

const map = { briefing: FileText, draft: PenLine, approval: ShieldCheck, followup: Reply, commitment: Handshake, report: BarChart3, alert: AlertTriangle } as const;
export const kindLabel: Record<Card["kind"], string> = { briefing: "Briefing", draft: "Draft", approval: "Approval", followup: "Follow-up", commitment: "Commitment", report: "Report", alert: "Alert" };
export function CardIcon({ kind }: { kind: Card["kind"] }) { const I = map[kind]; return <I size={15} aria-hidden />; }
