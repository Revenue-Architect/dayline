import {
  useRef,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Tray, useIsDesktop } from "../../vendor/morphlet/morphlet";
import { useTrayContext } from "../../vendor/morphlet/morphlet/context";
import { TRAY_INSTANT_IN_TESTS } from "./trayMotion";
import { LayerDepthProvider, useLayeredWidth } from "./CardLayers";

/**
 * A button that becomes its panel: one morphlet card grows out of the button,
 * its frame and corners springing to the panel's size, and folds back into it
 * on close. On desktop the card sits next to the button; on phones it is a
 * bottom sheet. Morphlet owns outside-press, Escape, focus return and the
 * inert page behind it.
 */
export type MorphTone = "accent" | "surface" | "solid";

export interface MorphPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean, options?: { restoreFocus?: boolean }) => void;
  /** Content of the trigger button. */
  trigger: ReactNode;
  triggerProps?: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "children">;
  triggerRef?: Ref<HTMLButtonElement>;
  onTriggerClick?: () => void;
  tone?: MorphTone;
  /** Keep the trigger's own look (no pill styling): for controls that only borrow the morph. */
  bare?: boolean;
  /** Kept for callers; morphlet picks the side that fits. */
  align?: "start" | "end";
  /** Panel width in px (morphlet clamps it to the viewport). */
  panelWidth?: number;
  /** False while a form in the card saves: no Escape, backdrop or swipe-down. */
  dismissible?: boolean;
  /** Desktop placement: next to the button, or a centred panel. */
  desktopPlacement?: "anchor" | "center";
  /** Named views inside the one card (Tray.View), controlled by the caller. */
  view?: string;
  defaultView?: string;
  onViewChange?: (view: string) => void;
  panelId?: string;
  panelRole?: string;
  panelLabel?: string;
  panelRef?: Ref<HTMLDivElement>;
  onPanelKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  /** After the card has folded back into the button. */
  onDidClose?: () => void;
  className?: string;
  children: ReactNode;
}

const assignRef = <T,>(ref: Ref<T> | undefined, value: T | null) => {
  if (typeof ref === "function") ref(value);
  else if (ref) (ref as React.MutableRefObject<T | null>).current = value;
};

/** The button itself: it hands itself to the tray as origin and anchor before opening. */
function TriggerButton({
  open,
  onOpenChange,
  trigger,
  triggerProps,
  triggerRef,
  onTriggerClick,
  tone,
  panelId,
  className,
  bare,
}: Pick<MorphPopoverProps, "open" | "onOpenChange" | "trigger" | "triggerProps" | "triggerRef" | "onTriggerClick" | "tone" | "panelId" | "className" | "bare">) {
  const tray = useTrayContext("MorphPopover");
  const button = useRef<HTMLButtonElement | null>(null);
  // Origin and anchor must be set in the same event that opens the tray.
  const claim = () => {
    tray.setOrigin(button.current);
    tray.setAnchor(button.current);
  };
  return (
    <button
      type="button"
      {...triggerProps}
      ref={(node) => {
        button.current = node;
        assignRef(triggerRef, node);
      }}
      className={`${bare ? "" : `k-tray-trigger k-tray-trigger--${tone} `}${className ?? ""} ${triggerProps?.className ?? ""}`.trim()}
      aria-expanded={open}
      aria-controls={open ? panelId : undefined}
      onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
        if (!open) claim();
        triggerProps?.onKeyDown?.(event);
      }}
      onClick={() => {
        if (!open) claim();
        if (onTriggerClick) onTriggerClick();
        else onOpenChange(!open);
      }}
    >
      {trigger}
    </button>
  );
}

export function MorphPopover({
  open,
  onOpenChange,
  trigger,
  triggerProps,
  triggerRef,
  onTriggerClick,
  tone = "surface",
  bare,
  panelWidth = 240,
  dismissible = true,
  desktopPlacement = "anchor",
  view,
  defaultView,
  onViewChange,
  panelId,
  panelRole,
  panelLabel,
  panelRef,
  onPanelKeyDown,
  onDidClose,
  className = "",
  children,
}: MorphPopoverProps) {
  // On phones the card is a bottom sheet, as wide as the other sheets.
  const desktop = useIsDesktop();
  // A form in this card that opens another narrows the card a step (CardLayers).
  const layered = useLayeredWidth(desktop ? panelWidth : Math.max(panelWidth, 420));
  return (
    <Tray.Root
      open={open}
      onOpenChange={(next) => onOpenChange(next, { restoreFocus: !next })}
      view={view}
      defaultView={defaultView}
      onViewChange={onViewChange}
    >
      <TriggerButton
        open={open}
        onOpenChange={onOpenChange}
        trigger={trigger}
        triggerProps={triggerProps}
        triggerRef={triggerRef}
        onTriggerClick={onTriggerClick}
        tone={tone}
        panelId={panelId}
        className={className}
        bare={bare}
      />
      <Tray.Content
        className={`k-tray-panel ${className ? `${className}-panel` : ""}`.trim()}
        placement="auto"
        desktopPlacement={desktopPlacement}
        maxWidth={layered.width}
        cornerRadius={20}
        backgroundColor="var(--console-surface)"
        instant={TRAY_INSTANT_IN_TESTS}
        onDidDismiss={onDidClose}
        dismissible={dismissible}
      >
        <LayerDepthProvider value={layered.setDepth}>
        {panelLabel && <Tray.Title className="k-tray-sr-title">{panelLabel}</Tray.Title>}
        <div
          ref={(node) => assignRef(panelRef, node)}
          id={panelId}
          className="k-tray-panel-body"
          role={panelRole}
          aria-label={panelLabel}
          onKeyDown={onPanelKeyDown}
        >
          {children}
        </div>
        </LayerDepthProvider>
      </Tray.Content>
    </Tray.Root>
  );
}
