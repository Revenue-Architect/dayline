import type { KeyboardEvent } from "react";
import { Indicator } from "@fluidkit/react";
import { cn } from "../lib/utils";

/**
 * A segmented view switcher or radio group. FluidKit's Indicator owns the thumb's motion: it rests on the
 * chosen option and follows a press dragged across the options (docs/08-ui-system.md §2). When `panelId`
 * is given it acts as a `tablist` controlling a `tabpanel`; otherwise as a form `radiogroup`. Either way it is one Tab
 * stop, and the arrow keys (Home, End) move the choice and the focus, as WAI-ARIA tabs and radio groups do (a11y QA,
 * 2026-11-30: every option was a Tab stop and the arrows did nothing).
 */
export function SegmentedTabs<V extends string>({ value, onChange, items, label, idPrefix, panelId, className }: {
  value: V;
  onChange: (value: V) => void;
  /** `badge`: a short count after the label ("1 new"), part of the option's name. */
  items: readonly { value: V; label: string; badge?: string }[];
  /** Accessible name of the tab list or radio group. */
  label: string;
  /** Option ids are `${idPrefix}-${value}`; give the panel `aria-labelledby` the chosen one when `panelId` is set. */
  idPrefix: string;
  /** The id of the element whose content the tabs switch (role="tabpanel"). Omit for a form choice. */
  panelId?: string;
  className?: string;
}) {
  const isTabs = !!panelId;
  const chosen = items.some((i) => i.value === value) ? value : items[0]?.value;
  const onKeyDown = (e: KeyboardEvent) => {
    const at = items.findIndex((i) => i.value === chosen);
    const to = e.key === "ArrowRight" || e.key === "ArrowDown" ? at + 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? at - 1
      : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
    if (to === null || !items.length) return;
    e.preventDefault();
    const next = items[(to + items.length) % items.length]!.value;
    onChange(next);
    document.getElementById(`${idPrefix}-${next}`)?.focus();
  };
  return (
    <Indicator.Root
      role={isTabs ? "tablist" : "radiogroup"}
      aria-label={label}
      trigger="press"
      value={value}
      onValueChange={(v) => onChange(v as V)}
      onKeyDown={onKeyDown}
      className={cn("isolate inline-flex gap-0.5 rounded-[11px] bg-panel-sunk p-[3px]", className)}
    >
      <Indicator.Thumb className="rounded-lg bg-card shadow-card" />
      {items.map((item) => {
        const active = value === item.value;
        return (
          <Indicator.Item
            key={item.value}
            value={item.value}
            role={isTabs ? "tab" : "radio"}
            id={`${idPrefix}-${item.value}`}
            aria-selected={isTabs ? active : undefined}
            aria-checked={isTabs ? undefined : active}
            aria-controls={panelId}
            tabIndex={item.value === chosen ? 0 : -1}
            className="h-7 max-md:h-10 rounded-lg border-0 bg-transparent px-3 text-[13px] font-[550] text-ink-muted transition-colors duration-150 aria-selected:text-ink aria-checked:text-ink"
          >
            {item.label}{item.badge && <span className="ml-1.5 rounded-full bg-line px-1.5 py-px text-[11.5px] font-semibold tabular-nums text-ink">{item.badge}</span>}
          </Indicator.Item>
        );
      })}
    </Indicator.Root>
  );
}
