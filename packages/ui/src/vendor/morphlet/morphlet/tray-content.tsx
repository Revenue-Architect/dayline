import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';

import { cx, flattenStyle } from '../ui/primitives';
import { useTrayContext } from './context';
import { useIsDesktop, useReducedMotion } from './media';
import {
  Presenter,
  topmostPresenter,
  type IPresenterElements,
  type TResolvedPlacement,
} from './presenter';
import type { ITrayContentProps } from './types';

const DEFAULTS = {
  CORNER_RADIUS: 32,
  HORIZONTAL_INSET: 16,
  BOTTOM_OFFSET: 16,
  TOP_INSET: 12,
  MAX_WIDTH: 480,
  ANCHOR_MAX_WIDTH: 380,
  PANEL_MARGIN: 24,
  BACKDROP_OPACITY: 0.3,
} as const;

const FOCUSABLE =
  'button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])';

/** Keeps Tab and Shift+Tab inside the top tray, like a native modal. */
function trapFocus(event: KeyboardEvent, card: HTMLElement) {
  const focusables = [...card.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) =>
      !element.hasAttribute('disabled') &&
      !element.closest('[inert]') &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility !== 'hidden'
  );
  if (focusables.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = document.activeElement;
  if (!card.contains(active) || active === card) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

interface IViewport {
  width: number;
  height: number;
  safeTop: number;
  safeBottom: number;
  /** Height of the on-screen keyboard over the bottom of the layout viewport. */
  keyboard: number;
}

let probe: HTMLDivElement | null = null;

/** Measures the same box the fixed tray layers fill, plus safe-area insets. */
function readViewport(): IViewport {
  if (!probe) {
    probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText =
      'position:fixed;inset:0;visibility:hidden;pointer-events:none;z-index:-1;' +
      'padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)';
    document.body.appendChild(probe);
  }
  const style = getComputedStyle(probe);
  // iOS Safari keeps the layout viewport and slides the keyboard over it;
  // the visual viewport shows what's left.
  const visual = window.visualViewport;
  const keyboard = visual
    ? Math.max(0, Math.round(probe.offsetHeight - (visual.height + visual.offsetTop)))
    : 0;
  return {
    width: probe.offsetWidth,
    height: probe.offsetHeight,
    safeTop: parseFloat(style.paddingTop) || 0,
    safeBottom: parseFloat(style.paddingBottom) || 0,
    keyboard: keyboard > 80 ? keyboard : 0,
  };
}

function useViewport(active: boolean) {
  const [viewport, setViewport] = useState<IViewport>(readViewport);
  useEffect(() => {
    if (!active) return;
    const update = () => setViewport(readViewport());
    update();
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    return () => {
      window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
    };
  }, [active]);
  return viewport;
}

export function TrayContent({
  children,
  style,
  className,
  placement = 'auto',
  desktopPlacement = 'center',
  backgroundColor,
  cornerRadius,
  horizontalInset = DEFAULTS.HORIZONTAL_INSET,
  bottomOffset = DEFAULTS.BOTTOM_OFFSET,
  topInset = DEFAULTS.TOP_INSET,
  maxWidth = DEFAULTS.MAX_WIDTH,
  backdropColor = '#000000',
  backdropOpacity = DEFAULTS.BACKDROP_OPACITY,
  dismissible = true,
  draggable = true,
  // KaizenOS: a dragged sheet stays solid; letting go folds it back into its trigger.
  fadeOnDrag = false,
  fullScreen: fullScreenProp,
  stack = false,
  closeOnBrowserBack = true,
  grabber,
  onDidPresent,
  onDidDismiss,
  instant = false,
  snapLayout = false,
  ...rest
}: ITrayContentProps) {
  const context = useTrayContext('Tray.Content');
  const { open, setOpen, onDidClose, origin, anchor, springs } = context;
  const fullScreen = fullScreenProp ?? context.fullScreen;
  const desktop = useIsDesktop();
  const reducedMotion = useReducedMotion();
  const resolvedPlacement: TResolvedPlacement =
    placement === 'auto' ? (desktop ? desktopPlacement : 'bottom') : placement;
  const isPopover = resolvedPlacement === 'anchor' && !fullScreen;

  const [isRendered, setIsRendered] = useState(open);
  if (open && !isRendered) setIsRendered(true);

  const viewport = useViewport(isRendered);

  const {
    backgroundColor: styleBackground,
    borderRadius: styleRadius,
    ...containerStyle
  } = flattenStyle(style);
  const cardColor = backgroundColor ?? (styleBackground as string | undefined) ?? '#FFFFFF';
  const radius =
    cornerRadius ?? (typeof styleRadius === 'number' ? styleRadius : DEFAULTS.CORNER_RADIUS);

  const presenterRef = useRef<Presenter>(null);
  presenterRef.current ??= new Presenter();
  const presenter = presenterRef.current;

  presenter.options = {
    springs,
    cardColor,
    cornerRadius: radius,
    bottomOffset,
    // The layer fades fully in so its frosted blur reads at full strength;
    // the dim lives in its colour. Popovers don't dim; clicking outside
    // still closes them.
    backdropOpacity: isPopover || backdropOpacity <= 0 ? 0 : 1,
    dismissible,
    draggable: draggable && !isPopover,
    fadeOnDrag,
    fullScreen,
    stack,
    placement: resolvedPlacement,
    reducedMotion,
    keyboardInset: viewport.keyboard,
    closeOnBrowserBack,
    instant,
    snapLayout,
  };
  const latest = useRef({ setOpen, onDidClose, onDidPresent, onDidDismiss, open, origin, anchor });
  latest.current = { setOpen, onDidClose, onDidPresent, onDidDismiss, open, origin, anchor };
  presenter.callbacks = {
    onWillDismiss: () => {
      if (latest.current.open) latest.current.setOpen(false);
    },
    onWillReopen: () => {
      if (!latest.current.open) latest.current.setOpen(true);
    },
    onDidPresent: () => latest.current.onDidPresent?.(),
    onDidDismiss: () => {
      if (!latest.current.open) {
        setIsRendered(false);
        latest.current.onDidClose();
      }
      latest.current.onDidDismiss?.();
    },
  };

  const layerRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const stackRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const coverRef = useRef<HTMLDivElement>(null);
  const snapshotsRef = useRef<HTMLDivElement>(null);
  const grabberRef = useRef<HTMLDivElement>(null);
  const announcerRef = useRef<HTMLDivElement>(null);
  const showGrabber =
    (grabber ?? (resolvedPlacement === 'bottom' && draggable)) && !fullScreen;

  useLayoutEffect(() => {
    if (!isRendered) {
      presenter.el = null;
      return;
    }
    presenter.el = {
      layer: layerRef.current,
      backdrop: backdropRef.current,
      stack: stackRef.current,
      card: cardRef.current,
      content: contentRef.current,
      cover: coverRef.current,
      snapshots: snapshotsRef.current,
      grabber: grabberRef.current,
    } as IPresenterElements;

    // KaizenOS: tolerate environments without ResizeObserver (jsdom).
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => presenter.relayout());
    observer?.observe(contentRef.current!);

    // Name the dialog after its current title, and announce new titles as
    // the tray moves between views, the way VoiceOver reads a new screen.
    const card = cardRef.current!;
    let labelled = '';
    let announceTimer = 0;
    const syncTitle = () => {
      const title = [...card.querySelectorAll<HTMLElement>('.morphlet-title')].find(
        // KaizenOS: a form hidden under a nested one (CardLayers) is not the current title.
        (node) => !node.closest('.morphlet-snapshot-out, .morphlet-snapshots, [hidden]')
      );
      if (!title) {
        card.removeAttribute('aria-labelledby');
        return;
      }
      card.setAttribute('aria-labelledby', title.id);
      const text = title.textContent?.trim() ?? '';
      if (labelled && text && text !== labelled) {
        window.clearTimeout(announceTimer);
        announceTimer = window.setTimeout(() => {
          if (announcerRef.current) announcerRef.current.textContent = text;
        }, 150);
      }
      labelled = text;
    };
    syncTitle();
    const titles = new MutationObserver(syncTitle);
    // KaizenOS: `hidden` flips when a nested form takes over the card.
    titles.observe(contentRef.current!, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });

    // Keep the page behind still; only the tray's own scroll views scroll.
    const layer = layerRef.current!;
    const onWheel = (event: WheelEvent) => {
      if (!(event.target as HTMLElement).closest('[data-morphlet-scroll]')) {
        event.preventDefault();
      }
    };
    layer.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      observer?.disconnect();
      titles.disconnect();
      window.clearTimeout(announceTimer);
      layer.removeEventListener('wheel', onWheel);
    };
  }, [isRendered, presenter]);

  useLayoutEffect(() => {
    if (!isRendered) return;
    if (open) {
      presenter.present(latest.current.origin, latest.current.anchor);
    } else {
      presenter.dismiss();
    }
  }, [open, isRendered, presenter]);

  useLayoutEffect(() => {
    if (open && isRendered) presenter.updateOrigin(origin);
  }, [origin, open, isRendered, presenter]);

  useLayoutEffect(() => {
    presenter.relayout();
  }, [viewport, fullScreen, radius, bottomOffset, resolvedPlacement, presenter]);

  useEffect(() => () => presenter.destroy(), [presenter]);

  useEffect(() => {
    if (!isRendered) return;
    const onKey = (event: KeyboardEvent) => {
      if (topmostPresenter() !== presenter) return;
      if (event.key === 'Escape') {
        presenter.backdropPress();
      } else if (event.key === 'Tab' && cardRef.current) {
        trapFocus(event, cardRef.current);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isRendered, presenter]);

  if (!isRendered) return null;

  const safeTop = viewport.safeTop;
  const keyboard = viewport.keyboard;
  const sizeStyle: CSSProperties = fullScreen
    ? {
        width: viewport.width,
        height: Math.max(0, viewport.height - keyboard),
        paddingTop: Math.max(safeTop, 8) + (Number(containerStyle.paddingTop) || 0),
        paddingBottom: viewport.safeBottom + (Number(containerStyle.paddingBottom) || 0),
      }
    : resolvedPlacement === 'bottom'
      ? {
          width: Math.max(0, Math.min(viewport.width - horizontalInset * 2, maxWidth)),
          maxHeight: Math.max(0, viewport.height - safeTop - topInset - bottomOffset - keyboard),
        }
      : {
          width: Math.max(
            0,
            Math.min(
              viewport.width - horizontalInset * 2,
              isPopover ? Math.min(maxWidth, DEFAULTS.ANCHOR_MAX_WIDTH) : maxWidth
            )
          ),
          maxHeight: Math.max(0, viewport.height - keyboard - DEFAULTS.PANEL_MARGIN * 2),
        };

  return createPortal(
    <div
      ref={layerRef}
      className="morphlet-layer"
      data-placement={fullScreen ? 'full-screen' : resolvedPlacement}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div
        ref={backdropRef}
        className="morphlet-backdrop"
        style={{
          backgroundColor: `color-mix(in srgb, ${backdropColor} ${backdropOpacity * 100}%, transparent)`,
        }}
        onClick={() => presenter.backdropPress()}
      />
      <div ref={announcerRef} role="status" aria-live="polite" className="morphlet-announcer" />
      <div ref={stackRef} className="morphlet-stack">
        <div
          ref={cardRef}
          role="dialog"
          aria-modal="true"
          tabIndex={-1}
          className="morphlet-card"
          style={{ backgroundColor: cardColor }}
          onPointerDown={(event) => presenter.pointerDown(event.nativeEvent)}
          onPointerMove={(event) => presenter.pointerMove(event.nativeEvent)}
          onPointerUp={(event) => presenter.pointerUp(event.nativeEvent)}
          onPointerCancel={(event) => presenter.pointerUp(event.nativeEvent)}
        >
          <div
            ref={contentRef}
            className={cx('ml-view morphlet-content', className)}
            data-fullscreen={fullScreen || undefined}
            style={{ ...containerStyle, ...sizeStyle }}
            {...rest}
          >
            {children}
          </div>
          <div ref={coverRef} className="morphlet-cover" />
          <div ref={snapshotsRef} className="morphlet-snapshots" />
          {showGrabber && <div ref={grabberRef} aria-hidden className="morphlet-grabber" />}
        </div>
      </div>
    </div>,
    document.body
  );
}
