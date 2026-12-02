import { AlertCircle, ArrowRight, Check, Clock, Minus, type LucideIcon } from "lucide-react";
import { Badge } from "@dayline/ui";

/**
 * A record's state as one of the app's five status roles (spec 2026-11-30 §8; docs/08-ui-system.md §1): ok = done or
 * healthy, info = under way or waiting on someone, warn = needs a look, danger = late or broken, neutral = not
 * started or parked. Always a soft wash with a glyph, so colour is never the only signal; never a border or bar.
 */
export type StatusRole = "ok" | "info" | "warn" | "danger" | "neutral";

const ROLE: Record<StatusRole, { variant: "ok" | "info" | "warn" | "high" | "neutral"; Icon: LucideIcon }> = {
  ok: { variant: "ok", Icon: Check },
  info: { variant: "info", Icon: ArrowRight },
  warn: { variant: "warn", Icon: Clock },
  danger: { variant: "high", Icon: AlertCircle },
  neutral: { variant: "neutral", Icon: Minus },
};

export function StatusPill({ role, children, className }: { role: StatusRole; children: React.ReactNode; className?: string }) {
  const { variant, Icon } = ROLE[role];
  return <Badge variant={variant} data-status-role={role} className={className}><Icon aria-hidden />{children}</Badge>;
}
