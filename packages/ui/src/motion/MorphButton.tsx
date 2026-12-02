import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Tray } from "../vendor/morphlet/morphlet";

/**
 * A multi-state button (ADR-024): one button whose label morphs between states (Approve → Working… →
 * Check outcome) instead of being swapped for another control. Every label sits in the same grid cell
 * so the button keeps the width of its widest state and nothing beside it jumps. The visible label is
 * a morphlet Tray.Morph crossfade with a light blur; `instant` skips it (keyboard actions never animate).
 */
export function MorphButton<S extends string>({ state, labels, instant, className, ...rest }: { state: S; /** The states reachable from here; the widest sets the width. */ labels: Partial<Record<S, ReactNode>>; instant?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const keys = Object.keys(labels) as S[];
  return (
    <button type="button" {...rest} className={className} data-state={state}>
      <span className="dl-morph-label">
        {keys.map((k) => <span key={k} className="dl-morph-sizer" aria-hidden>{labels[k]}</span>)}
        {instant
          ? <span className="dl-morph-current">{labels[state]}</span>
          : <Tray.Morph value={state} transition="fade" className="dl-morph-current">{labels[state]}</Tray.Morph>}
      </span>
    </button>
  );
}
