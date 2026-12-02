import {
  Spring,
  springFromResponse,
  whenAllRest,
  withoutBounce,
  type ISpringOwner,
} from './springs';
import type { IPhysicalSpring, IResolvedTrayAnimation } from './types';

/* Gesture constants from MorphletViewController+Gestures.mm */
const DISMISS_THRESHOLD = 120;
const FADE_DISTANCE = DISMISS_THRESHOLD * 2.5;
const DRAG_SLOP = 6;
/** Most a flick needs to travel (projected) to dismiss, however tall the tray. */
const MAX_DISMISS_DISTANCE = 220;

/**
 * Where a flick would come to rest, from Apple's "Designing Fluid
 * Interfaces": the same exponential decay as scroll deceleration.
 */
const project = (velocity: number, decelerationRate = 0.998) =>
  ((velocity / 1000) * decelerationRate) / (1 - decelerationRate);

/* Stack constants from MorphletViewController+Stack.mm */
const STACK_SCALE_STEP = 0.06;
const STACK_MINIMUM_SCALE = 0.7;
const STACK_LIFT_STEP = 14;

/* Desktop panel geometry */
const EDGE = 16;
const ANCHOR_GAP = 10;
/** Centred panels sit a little above true centre, where the eye expects them. */
const OPTICAL_CENTER = 0.45;

const rubberBand = (offset: number, dimension: number) =>
  (1 - 1 / ((offset * 0.55) / dimension + 1)) * dimension;

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), Math.max(min, max));

type TState = 'dismissed' | 'presenting' | 'presented' | 'dismissing';

export type TResolvedPlacement = 'bottom' | 'center' | 'anchor';

interface IFrame {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface IPresenterOptions {
  springs: IResolvedTrayAnimation;
  cardColor: string;
  cornerRadius: number;
  bottomOffset: number;
  /** Backdrop layer visibility, 0 or 1; the dim amount is in its colour. */
  backdropOpacity: number;
  dismissible: boolean;
  draggable: boolean;
  fadeOnDrag: boolean;
  fullScreen: boolean;
  stack: boolean;
  placement: TResolvedPlacement;
  reducedMotion: boolean;
  /** Height of the on-screen keyboard covering the bottom of the viewport. */
  keyboardInset: number;
  /** Push a history entry while open, so the browser's Back closes the tray. */
  closeOnBrowserBack: boolean;
  /** KaizenOS: appear and leave with no animation (keyboard shortcuts). */
  instant: boolean;
  /** KaizenOS: content resizes snap instead of springing (results changing while typing). */
  snapLayout: boolean;
}

export interface IPresenterCallbacks {
  onWillDismiss: () => void;
  /** The user caught the tray mid-close; React should treat it as open. */
  onWillReopen: () => void;
  onDidPresent: () => void;
  onDidDismiss: () => void;
}

export interface IPresenterElements {
  layer: HTMLDivElement;
  backdrop: HTMLDivElement;
  stack: HTMLDivElement;
  card: HTMLDivElement;
  content: HTMLDivElement;
  cover: HTMLDivElement;
  snapshots: HTMLDivElement;
  grabber: HTMLDivElement | null;
}

/** Open presenters in presentation order; the last one is on top. */
const openPresenters: Presenter[] = [];

/** Elements this module made inert, so it only ever restores its own. */
const inerted = new Set<Element>();

/**
 * While a tray is open, everything else (the page and any tray beneath)
 * is inert: unreachable by Tab, clicks and screen readers, like a native
 * modal. Called whenever the top tray changes.
 */
const updateOpenState = () => {
  const top = topmostPresenter();
  document.documentElement.classList.toggle('morphlet-open', !!top);
  const keep = top?.el?.layer;
  for (const child of Array.from(document.body.children)) {
    if (child.tagName === 'SCRIPT' || child.tagName === 'STYLE') continue;
    const shouldInert = !!top && child !== keep && !isClosingLayer(child);
    if (shouldInert && !(child as HTMLElement).inert) {
      (child as HTMLElement).inert = true;
      inerted.add(child);
    } else if (!shouldInert && inerted.has(child)) {
      (child as HTMLElement).inert = false;
      inerted.delete(child);
    }
  }
};

/** A tray on its way out stays live so it can be caught mid-close. */
const isClosingLayer = (element: Element) =>
  openPresenters.some((presenter) => presenter.isClosing && presenter.el?.layer === element);

let historyBound = false;
let nextHistoryKey = 1;

/** Browser Back closes the top tray that pushed a history entry. */
const bindHistory = () => {
  if (historyBound) return;
  historyBound = true;
  window.addEventListener('popstate', (event) => {
    const top = topmostPresenter();
    const key = (event.state as { morphlet?: number } | null)?.morphlet;
    top?.historyPopped(key);
  });
};

const quick = (response: number) => springFromResponse(response, 1);

/**
 * Web port of MorphletViewController: owns the springs for one tray and
 * writes the card, backdrop and stack styles directly to the DOM each frame.
 */
export class Presenter implements ISpringOwner {
  options!: IPresenterOptions;
  callbacks!: IPresenterCallbacks;
  el: IPresenterElements | null = null;

  private state: TState = 'dismissed';
  private generation = 0;
  private morphing = false;

  private readonly x = new Spring(0, 0.75, this);
  private readonly y = new Spring(0, 0.75, this);
  private readonly w = new Spring(0, 0.75, this);
  private readonly h = new Spring(0, 0.75, this);
  private readonly radius = new Spring(0, 0.5, this);
  private readonly offset = new Spring(0, 0.5, this);
  /** Scale used by the desktop pop in and out. */
  private readonly zoom = new Spring(1, 0.0005, this);
  /** Card blur in px, for the desktop pop. */
  private readonly blur = new Spring(0, 0.05, this);
  private readonly alpha = new Spring(1, 0.002, this);
  private readonly backdrop = new Spring(0, 0.002, this);
  private readonly cover = new Spring(0, 0.002, this);
  private readonly snapshotAlpha = new Spring(0, 0.002, this);
  /** 0 → 1 as morphing content sharpens into place. */
  private readonly reveal = new Spring(1, 0.002, this);
  /** Elevation: 0 sits flat like the trigger, 1 floats with a full shadow. */
  private readonly lift = new Spring(1, 0.002, this);
  private readonly stackScale = new Spring(1, 0.0005, this);
  private readonly stackLift = new Spring(0, 0.5, this);
  private readonly originAlpha = new Spring(1, 0.002, this);

  private contentSize = { w: 0, h: 0 };
  private host = { w: 0, h: 0 };

  private origin: HTMLElement | null = null;
  private originFading = false;
  private snapshot: HTMLElement | null = null;
  private snapshotSize = { w: 0, h: 0, scale: 1 };
  private restoreFocus: HTMLElement | null = null;

  private anchor: HTMLElement | null = null;
  private anchorRect: DOMRect | null = null;
  private anchorSide: 'below' | 'above' = 'below';

  private stackDepth = 0;
  private didPushStack = false;

  private historyKey = 0;
  private pushedHistory = false;
  /** Set when a press re-caught a closing tray; its click must not fire. */
  private caught = false;

  private drag: {
    pointerId: number;
    startX: number;
    startY: number;
    base: number;
    scroll: HTMLElement | null;
    active: boolean;
    samples: { t: number; y: number }[];
  } | null = null;
  private dragOffset = 0;

  get isClosing() {
    return this.state === 'dismissing' || this.state === 'dismissed';
  }

  private get placement(): TResolvedPlacement {
    if (this.options.fullScreen) return 'bottom';
    if (this.options.placement === 'anchor' && !this.anchorRect) return 'center';
    return this.options.placement;
  }

  /* ----------------------------------------------------------------------
   * Geometry
   * -------------------------------------------------------------------- */

  private measure() {
    const el = this.el;
    if (!el) return;
    this.host = { w: el.layer.clientWidth, h: el.layer.clientHeight };
    this.contentSize = { w: el.content.offsetWidth, h: el.content.offsetHeight };
    const anchor = this.anchor;
    this.anchorRect =
      this.options.placement === 'anchor' && anchor?.isConnected
        ? restingRect(anchor, el.layer)
        : null;
  }

  private chooseAnchorSide() {
    const rect = this.anchorRect;
    if (!rect) return;
    const below = this.host.h - rect.bottom - EDGE - ANCHOR_GAP;
    const above = rect.top - EDGE - ANCHOR_GAP;
    this.anchorSide = this.contentSize.h <= below || below >= above ? 'below' : 'above';
  }

  private targetFrame(): IFrame {
    const { w, h } = this.contentSize;
    const { w: hostW, h: hostH } = this.host;

    switch (this.placement) {
      case 'center': {
        const visible = hostH - this.options.keyboardInset;
        return {
          x: (hostW - w) / 2,
          y: clamp(Math.round((visible - h) * OPTICAL_CENTER), EDGE, visible - EDGE - h),
          w,
          h,
        };
      }
      case 'anchor': {
        const rect = this.anchorRect!;
        const y =
          this.anchorSide === 'below' ? rect.bottom + ANCHOR_GAP : rect.top - ANCHOR_GAP - h;
        const alignRight = rect.left + rect.width / 2 > hostW / 2;
        const x = alignRight ? rect.right - w : rect.left;
        return {
          x: clamp(x, EDGE, hostW - EDGE - w),
          y: clamp(y, EDGE, hostH - EDGE - h),
          w,
          h,
        };
      }
      default: {
        // Rides the on-screen keyboard: the tray rests just above it.
        const inset = (this.options.fullScreen ? 0 : this.options.bottomOffset) +
          this.options.keyboardInset;
        return { x: (hostW - w) / 2, y: hostH - inset - h, w, h };
      }
    }
  }

  /** Where the desktop pop scales from: the anchor's edge, or the centre. */
  private popOrigin(frame: IFrame) {
    const rect = this.anchorRect;
    if (this.placement !== 'anchor' || !rect) return '50% 50%';
    const x = clamp(rect.left + rect.width / 2 - frame.x, 0, frame.w);
    return `${x}px ${this.anchorSide === 'below' ? 0 : frame.h}px`;
  }

  private targetRadius() {
    return this.options.fullScreen ? 0 : this.options.cornerRadius;
  }

  private offscreenOffset() {
    return Math.max(0, this.host.h - this.y.target) + 8;
  }

  private setFrame(frame: IFrame) {
    this.x.set(frame.x);
    this.y.set(frame.y);
    this.w.set(frame.w);
    this.h.set(frame.h);
  }

  private animateFrame(frame: IFrame, spring: IPhysicalSpring) {
    this.x.to(frame.x, spring);
    this.y.to(frame.y, spring);
    this.w.to(frame.w, spring);
    this.h.to(frame.h, spring);
  }

  private get frameSprings() {
    return [this.x, this.y, this.w, this.h];
  }

  /* ----------------------------------------------------------------------
   * Rendering
   * -------------------------------------------------------------------- */

  render() {
    const el = this.el;
    if (!el) return;
    const w = this.w.value;
    const h = this.h.value;

    el.backdrop.style.opacity = String(this.backdrop.value);
    el.stack.style.transform =
      this.stackScale.value === 1 && this.stackLift.value === 0
        ? ''
        : `translate3d(0, ${this.stackLift.value}px, 0) scale(${this.stackScale.value})`;

    const card = el.card.style;
    card.left = `${this.x.value}px`;
    card.top = `${this.y.value}px`;
    card.width = `${Math.max(0, w)}px`;
    card.height = `${Math.max(0, h)}px`;
    card.borderRadius = `${Math.max(0, this.radius.value)}px`;
    card.opacity = String(this.alpha.value);
    const transforms: string[] = [];
    if (this.offset.value !== 0) transforms.push(`translate3d(0, ${this.offset.value}px, 0)`);
    if (this.zoom.value !== 1) transforms.push(`scale(${this.zoom.value})`);
    card.transform = transforms.join(' ');
    card.filter = this.blur.value > 0.05 ? `blur(${this.blur.value}px)` : '';

    const lift = Math.min(1, Math.max(0, this.lift.value));
    card.boxShadow =
      this.options.fullScreen || lift === 0
        ? ''
        : `0 ${18 * lift}px ${48 * lift}px rgba(0, 0, 0, ${0.14 * lift}), ` +
          `0 ${2 * lift}px ${6 * lift}px rgba(0, 0, 0, ${0.05 * lift}), ` +
          `0 0 0 0.5px rgba(0, 0, 0, ${0.06 * lift})`;

    // While morphing, content hangs from the bottom centre of the card so
    // it rises out of the trigger, sharpening from a blur as it arrives.
    const content = el.content.style;
    content.transform = this.morphing
      ? `translate3d(${(w - this.contentSize.w) / 2}px, ${h - this.contentSize.h}px, 0)`
      : '';
    const reveal = Math.min(1, Math.max(0, this.reveal.value));
    content.opacity = reveal === 1 ? '' : String(reveal);
    const contentBlur = (1 - reveal) * 10;
    content.filter = contentBlur > 0.05 ? `blur(${contentBlur}px)` : '';

    el.cover.style.opacity = String(this.cover.value);
    if (el.grabber) el.grabber.style.opacity = String(reveal * Math.min(1, this.alpha.value));

    const snapshot = this.snapshot;
    if (snapshot) {
      const { w: sw, h: sh, scale } = this.snapshotSize;
      const alpha = Math.min(1, Math.max(0, this.snapshotAlpha.value));
      snapshot.style.left = `${w / 2 - sw / 2}px`;
      snapshot.style.top = `${h - (sh * scale) / 2 - sh / 2}px`;
      snapshot.style.opacity = String(alpha);
      snapshot.style.filter = alpha < 0.99 ? `blur(${(1 - alpha) * 6}px)` : '';
    }

    if (this.originFading && this.origin) {
      this.origin.style.opacity = String(this.originAlpha.value);
    }
  }

  /* ----------------------------------------------------------------------
   * Presentation
   * -------------------------------------------------------------------- */

  present(origin: HTMLElement | null, anchor: HTMLElement | null) {
    const el = this.el;
    if (!el || this.state === 'presenting' || this.state === 'presented') return;

    if (this.state === 'dismissing') {
      this.represent();
      return;
    }

    this.generation += 1;
    const generation = this.generation;
    this.state = 'presenting';
    // Return focus to the trigger on close (Safari doesn't focus buttons on click).
    this.restoreFocus = anchor ?? (document.activeElement as HTMLElement | null);
    openPresenters.push(this);
    updateOpenState();
    el.layer.style.zIndex = String(1000 + openPresenters.length);
    this.pushHistory();

    this.anchor = anchor;
    this.measure();
    this.chooseAnchorSide();
    const target = this.targetFrame();
    const { springs, backdropOpacity, reducedMotion } = this.options;
    const finish = () => {
      if (generation === this.generation) this.finishPresenting();
    };

    this.dragOffset = 0;
    this.offset.set(0);
    this.zoom.set(1);
    this.blur.set(0);
    this.alpha.set(1);
    this.backdrop.set(0);
    this.cover.set(0);
    this.reveal.set(1);
    this.lift.set(1);
    this.stackScale.set(1);
    this.stackLift.set(0);
    this.stackDepth = 0;
    el.card.style.transformOrigin = '50% 50%';

    // KaizenOS: a shortcut opens the tray at rest, with no frames in between.
    if (this.options.instant) {
      this.setFrame(target);
      this.radius.set(this.targetRadius());
      this.backdrop.set(backdropOpacity);
      this.render();
      this.finishPresenting();
      return;
    }

    // Reduce Motion: dissolve in place instead of sliding or zooming.
    if (reducedMotion) {
      this.setFrame(target);
      this.radius.set(this.targetRadius());
      this.alpha.set(0);
      this.pushStack(quick(0.3));
      this.alpha.to(1, quick(0.25)).onRest(finish);
      this.backdrop.to(this.stackDepth > 0 ? 0 : backdropOpacity, quick(0.3));
      return;
    }

    const morphable = origin && origin.isConnected && origin.getBoundingClientRect().width > 0;

    if (morphable) {
      this.prepareMorph(origin);
      this.pushStack(springs.morph);
      this.animateFrame(target, springs.morph);
      this.radius.to(this.targetRadius(), springs.morph);
      this.backdrop.to(this.stackDepth > 0 ? 0 : backdropOpacity, springs.morph);
      this.lift.to(1, withoutBounce(springs.morph));
      this.snapshotAlpha.to(0, quick(0.18));
      this.cover.to(0, quick(0.32), { delay: 0.04 });
      this.reveal.to(1, quick(0.36), { delay: 0.03 });
      whenAllRest(this.frameSprings, () => {
        if (generation !== this.generation) return;
        this.morphing = false;
        this.removeSnapshot();
        this.render();
        this.finishPresenting();
      });
      return;
    }

    this.setFrame(target);
    this.radius.set(this.targetRadius());

    if (this.placement === 'bottom') {
      // Phone sheet: rise from below the screen edge.
      this.offset.set(this.offscreenOffset());
      this.pushStack(springs.present);
      this.offset.to(0, springs.present).onRest(finish);
      this.backdrop.to(backdropOpacity, springs.present);
      return;
    }

    // Desktop panel or popover: pop in, sharpening as it settles.
    el.card.style.transformOrigin = this.popOrigin(target);
    const isAnchor = this.placement === 'anchor';
    this.zoom.set(isAnchor ? 0.86 : 0.92);
    this.offset.set(isAnchor ? 0 : 14);
    this.alpha.set(0);
    this.blur.set(isAnchor ? 4 : 8);
    this.pushStack(springs.present);
    this.zoom.to(1, springs.present);
    this.offset.to(0, springs.present);
    this.alpha.to(1, quick(0.22));
    this.blur.to(0, quick(0.3));
    this.backdrop.to(this.stackDepth > 0 ? 0 : backdropOpacity, springs.present);
    whenAllRest([this.zoom, this.offset], finish);
  }

  /**
   * Reopened while closing (caught by the user, or `open` flipped back):
   * spring back to rest from wherever the tray is right now. The trigger
   * stays hidden, so closing again still folds back into it.
   */
  private represent() {
    this.generation += 1;
    const generation = this.generation;
    this.state = 'presenting';
    this.morphing = false;
    if (this.origin?.isConnected) {
      if (this.originFading) {
        this.origin.style.opacity = '';
        this.originFading = false;
      }
      this.origin.style.visibility = 'hidden';
    } else {
      this.origin = null;
    }
    this.removeSnapshot();
    if (this.el) this.el.layer.style.pointerEvents = '';
    if (!openPresenters.includes(this)) openPresenters.push(this);
    updateOpenState();
    this.pushHistory();

    const { springs, backdropOpacity } = this.options;
    this.measure();
    this.animateFrame(this.targetFrame(), springs.present);
    this.radius.to(this.targetRadius(), springs.present);
    this.offset.to(0, springs.present);
    this.zoom.to(1, springs.present);
    this.blur.to(0, quick(0.2));
    this.alpha.to(1, springs.present);
    this.reveal.to(1, quick(0.2));
    this.lift.to(1, quick(0.3));
    this.cover.to(0, quick(0.2));
    this.backdrop.to(backdropOpacity, springs.present);
    if (this.options.stack && !this.didPushStack) this.pushStack(springs.present);
    whenAllRest([...this.frameSprings, this.offset, this.zoom], () => {
      if (generation === this.generation) this.finishPresenting();
    });
  }

  private finishPresenting() {
    if (this.state !== 'presenting') return;
    this.state = 'presented';
    const card = this.el?.card;
    if (card && !card.contains(document.activeElement)) {
      card.focus({ preventScroll: true });
    }
    this.callbacks.onDidPresent();
  }

  private prepareMorph(origin: HTMLElement) {
    this.morphing = true;
    this.origin = origin;
    const rect = restingRect(origin, this.el!.layer);
    const frame = { x: rect.left, y: rect.top, w: rect.width, h: rect.height };

    this.el!.cover.style.backgroundColor = visibleColor(origin, this.options.cardColor);
    this.installSnapshot(origin, frame.w);
    this.setFrame(frame);
    this.radius.set(cornerRadiusOf(origin, frame.w));
    this.cover.set(1);
    this.snapshotAlpha.set(1);
    this.reveal.set(0);
    this.lift.set(0);

    origin.style.visibility = 'hidden';
  }

  private installSnapshot(origin: HTMLElement, frameWidth: number) {
    this.removeSnapshot();
    const width = origin.offsetWidth;
    const height = origin.offsetHeight;
    const clone = origin.cloneNode(true) as HTMLElement;
    clone.removeAttribute('id');
    clone.querySelectorAll('[id]').forEach((element) => element.removeAttribute('id'));
    clone.removeAttribute('data-pressed');
    clone.setAttribute('aria-hidden', 'true');
    clone.setAttribute('inert', '');
    Object.assign(clone.style, {
      position: 'absolute',
      margin: '0',
      width: `${width}px`,
      height: `${height}px`,
      maxWidth: 'none',
      visibility: 'visible',
      opacity: '0',
      background: 'transparent',
      boxShadow: 'none',
      borderColor: 'transparent',
      filter: 'none',
      scale: '1',
      transition: 'none',
      transformOrigin: 'center',
      transform: `scale(${width > 0 ? frameWidth / width : 1})`,
      pointerEvents: 'none',
    });
    this.snapshotSize = { w: width, h: height, scale: width > 0 ? frameWidth / width : 1 };
    this.snapshot = clone;
    this.el!.snapshots.appendChild(clone);
  }

  private removeSnapshot() {
    this.snapshot?.remove();
    this.snapshot = null;
  }

  /** Content or viewport changed size. */
  relayout() {
    if (!this.el || this.state === 'dismissed' || this.state === 'dismissing') return;
    this.measure();
    const target = this.targetFrame();
    const { springs, reducedMotion } = this.options;

    if (this.morphing) {
      this.animateFrame(target, springs.morph);
      this.radius.to(this.targetRadius(), springs.morph);
      return;
    }
    if (this.state === 'presenting') {
      this.setFrame(target);
      this.radius.set(this.targetRadius());
      return;
    }
    const spring = reducedMotion ? withoutBounce(springs.layout) : springs.layout;
    if (this.options.snapLayout) {
      this.setFrame(target);
      this.radius.set(this.targetRadius());
    } else {
      this.animateFrame(target, spring);
      this.radius.to(this.targetRadius(), spring);
    }
    // KaizenOS: a popover that becomes a centred panel (a menu turning into a
    // form) gains the panel's dim backdrop, and loses it going back.
    const backdrop = this.stackDepth > 0 ? 0 : this.options.backdropOpacity;
    if (this.backdrop.target !== backdrop) this.backdrop.to(backdrop, spring);
  }

  /* ----------------------------------------------------------------------
   * Dismissal
   * -------------------------------------------------------------------- */

  dismiss(velocity = 0) {
    const el = this.el;
    if (!el || this.state === 'dismissed' || this.state === 'dismissing') return;

    this.generation += 1;
    const generation = this.generation;
    this.state = 'dismissing';
    this.morphing = false;
    this.cancelDrag();
    if (el.card.contains(document.activeElement)) {
      (document.activeElement as HTMLElement).blur();
    }
    el.layer.style.pointerEvents = 'none';
    updateOpenState();
    this.popHistory();

    const { springs, reducedMotion } = this.options;
    const finish = () => {
      if (generation === this.generation) this.finishDismissing();
    };
    // KaizenOS: a shortcut-opened tray leaves at once too.
    if (this.options.instant) {
      this.removeSnapshot();
      this.alpha.set(0);
      this.backdrop.set(0);
      this.finishDismissing();
      return;
    }
    const origin = this.origin;
    const dragged = Math.abs(this.offset.value) >= 1;
    // KaizenOS: a dragged sheet folds back into its trigger too, from wherever
    // the finger left it, as long as the trigger is on screen to fold into.
    const foldsIntoOrigin = !!origin && isOnScreen(origin) && !reducedMotion;

    this.restoreStack(
      // Dayline: fold back on the dismiss spring, so closing is quicker than opening (docs/08 §4).
      reducedMotion ? quick(0.3) : foldsIntoOrigin ? withoutBounce(springs.dismiss) : springs.dismiss
    );

    if (foldsIntoOrigin) {
      this.morphOut(origin, generation);
      return;
    }

    this.removeSnapshot();
    this.reveal.set(1);
    if (origin && origin.style.visibility === 'hidden') {
      this.originFading = true;
      this.originAlpha.set(0);
      origin.style.visibility = '';
      this.originAlpha.to(1, springs.dismiss);
    }

    if (reducedMotion) {
      this.alpha.to(0, quick(0.2)).onRest(finish);
      this.backdrop.to(0, quick(0.25));
      return;
    }

    if (this.placement !== 'bottom' && !dragged) {
      // Desktop panel or popover: shrink back a touch and dissolve.
      const isAnchor = this.placement === 'anchor';
      this.el!.card.style.transformOrigin = this.popOrigin({
        x: this.x.value,
        y: this.y.value,
        w: this.w.value,
        h: this.h.value,
      });
      this.zoom.to(isAnchor ? 0.9 : 0.95, springs.dismiss);
      this.offset.to(isAnchor ? 0 : 8, springs.dismiss);
      this.blur.to(isAnchor ? 2 : 4, quick(0.2));
      this.alpha.to(0, quick(0.18)).onRest(finish);
      this.backdrop.to(0, springs.dismiss);
      return;
    }

    this.offset.to(this.offscreenOffset(), springs.dismiss, { velocity }).onRest(finish);
    this.backdrop.to(0, springs.dismiss);
  }

  private morphOut(origin: HTMLElement, generation: number) {
    this.morphing = true;
    const rect = restingRect(origin, this.el!.layer);
    const frame = { x: rect.left, y: rect.top, w: rect.width, h: rect.height };

    this.installSnapshot(origin, frame.w);
    this.snapshotAlpha.set(0);
    this.el!.cover.style.backgroundColor = visibleColor(origin, this.options.cardColor);

    // Dayline: the dismiss spring (shorter response than morph), so exit is faster than enter.
    const spring = withoutBounce(this.options.springs.dismiss);
    this.offset.to(0, spring);
    this.zoom.to(1, spring);
    this.blur.to(0, quick(0.2));
    this.alpha.to(1, spring);
    this.animateFrame(frame, spring);
    this.radius.to(cornerRadiusOf(origin, frame.w), spring);
    this.backdrop.to(0, spring);
    this.lift.to(0, spring);
    this.reveal.to(0, quick(0.2));
    this.cover.to(1, quick(0.22));
    // Dayline: start the trigger's label sooner, so the card is never blank between the two fades.
    this.snapshotAlpha.to(1, quick(0.25), { delay: 0.05 });

    whenAllRest(this.frameSprings, () => {
      if (generation !== this.generation) return;
      // Hand off: the real trigger reappears under the card, which fades.
      this.showOrigin();
      this.alpha.to(0, quick(0.2)).onRest(() => {
        if (generation === this.generation) this.finishDismissing();
      });
    });
  }

  private pushHistory() {
    if (!this.options.closeOnBrowserBack || this.pushedHistory) return;
    bindHistory();
    this.historyKey = nextHistoryKey++;
    this.pushedHistory = true;
    history.pushState({ ...(history.state ?? {}), morphlet: this.historyKey }, '');
  }

  /** Closing through the UI: step back over our own history entry. */
  private popHistory() {
    if (!this.pushedHistory) return;
    this.pushedHistory = false;
    if ((history.state as { morphlet?: number } | null)?.morphlet === this.historyKey) {
      history.back();
    }
  }

  /** The browser went back; close if our entry is no longer current. */
  historyPopped(key: number | undefined) {
    if (!this.pushedHistory || key === this.historyKey) return;
    this.pushedHistory = false;
    if (this.options.dismissible) {
      this.callbacks.onWillDismiss();
    } else {
      this.pushHistory();
    }
  }

  /** A different trigger now owns the open tray: hide it, show the old one. */
  updateOrigin(origin: HTMLElement | null) {
    if (this.state !== 'presented' || this.morphing || origin === this.origin) return;
    if (!origin || !origin.isConnected) return;
    this.showOrigin();
    this.origin = origin;
    origin.style.visibility = 'hidden';
  }

  private showOrigin() {
    const origin = this.origin;
    if (!origin) return;
    origin.style.visibility = '';
    if (this.originFading) {
      origin.style.opacity = '';
      this.originFading = false;
    }
  }

  private finishDismissing() {
    if (this.state !== 'dismissing') return;
    this.state = 'dismissed';
    this.morphing = false;
    this.showOrigin();
    this.origin = null;
    this.anchor = null;
    this.removeSnapshot();
    this.didPushStack = false;
    const index = openPresenters.indexOf(this);
    if (index >= 0) openPresenters.splice(index, 1);
    updateOpenState();

    const focus = this.restoreFocus;
    this.restoreFocus = null;
    if (focus?.isConnected) focus.focus({ preventScroll: true });
    if (this.el) this.el.layer.style.pointerEvents = '';
    this.callbacks.onDidDismiss();
  }

  /** Tear down without animation (unmounted while open). */
  destroy() {
    if (this.state === 'dismissed') return;
    this.generation += 1;
    this.state = 'dismissing';
    this.restoreStack(this.options.springs.dismiss);
    this.finishDismissing();
  }

  /* ----------------------------------------------------------------------
   * Stack
   * -------------------------------------------------------------------- */

  private presentersBelow() {
    const index = openPresenters.indexOf(this);
    return index > 0 ? openPresenters.slice(0, index).reverse() : [];
  }

  private pushStack(spring: IPhysicalSpring) {
    if (!this.options.stack) return;
    const below = this.presentersBelow();
    below.forEach((presenter, i) => presenter.setStackDepth(i + 1, spring));
    this.didPushStack = below.length > 0;
  }

  private restoreStack(spring: IPhysicalSpring) {
    if (!this.didPushStack) return;
    this.didPushStack = false;
    this.presentersBelow().forEach((presenter, i) => presenter.setStackDepth(i, spring));
  }

  private setStackDepth(depth: number, spring: IPhysicalSpring) {
    if (this.stackDepth === depth || !this.el) return;
    this.stackDepth = depth;

    if (depth <= 0 || this.options.reducedMotion) {
      this.stackScale.to(1, spring);
      this.stackLift.to(0, spring);
    } else {
      const scale = Math.max(STACK_MINIMUM_SCALE, 1 - STACK_SCALE_STEP * depth);
      const cardTop = this.y.target;
      const midY = this.host.h / 2;
      const scaledTop = midY + (cardTop - midY) * scale;
      this.stackScale.to(scale, spring);
      this.stackLift.to(cardTop - STACK_LIFT_STEP * depth - scaledTop, spring);
    }
    if (this.state === 'presented' || this.state === 'presenting') {
      this.backdrop.to(depth > 0 ? 0 : this.options.backdropOpacity, spring);
    }
  }

  /* ----------------------------------------------------------------------
   * Drag to dismiss
   * -------------------------------------------------------------------- */

  pointerDown(event: PointerEvent) {
    if (event.button !== 0) return;
    // Interruptible: grabbing a tray on its way out catches it and reopens
    // it from where it is, instead of waiting for the close to finish.
    if (this.state === 'dismissing' && !this.options.reducedMotion) {
      this.caught = true;
      this.represent();
      this.callbacks.onWillReopen();
    }
    if (!this.options.draggable || this.morphing) return;
    if (this.state !== 'presented' && this.state !== 'presenting') return;
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;

    const scroll = target.closest<HTMLElement>('[data-morphlet-scroll]');
    const scrollable = scroll && scroll.scrollHeight > scroll.clientHeight + 0.5 ? scroll : null;

    this.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      base: this.offset.value,
      scroll: scrollable,
      active: false,
      samples: [{ t: event.timeStamp, y: event.clientY }],
    };
  }

  pointerMove(event: PointerEvent) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;

    if (!drag.active) {
      if (Math.abs(dx) < DRAG_SLOP && Math.abs(dy) < DRAG_SLOP) return;
      if (Math.abs(dx) > Math.abs(dy)) {
        this.drag = null;
        return;
      }
      if (drag.scroll && (drag.scroll.scrollTop > 0.5 || dy < 0)) {
        this.drag = null;
        return;
      }
      drag.active = true;
      drag.base = this.offset.value;
      try {
        this.el?.card.setPointerCapture(event.pointerId);
      } catch {
        // The pointer already ended; the drag still tracks through the card.
      }
      this.el?.card.classList.add('morphlet-dragging');
      this.offset.set(this.offset.value);
      this.zoom.set(1);
      this.blur.set(0);
      this.finishPresenting();
    }

    drag.samples.push({ t: event.timeStamp, y: event.clientY });
    if (drag.samples.length > 6) drag.samples.shift();
    this.dragOffset = drag.base + dy;
    this.applyDragOffset();
  }

  pointerUp(event: PointerEvent) {
    if (this.caught) {
      this.caught = false;
      swallowNextClick(this.el?.card);
    }
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    this.drag = null;
    if (!drag.active) return;
    this.el?.card.classList.remove('morphlet-dragging');
    swallowNextClick(this.el?.card);

    const first = drag.samples[0]!;
    const last = drag.samples[drag.samples.length - 1]!;
    const elapsed = (last.t - first.t) / 1000;
    const velocity =
      elapsed > 0 && event.type !== 'pointercancel' ? (last.y - first.y) / elapsed : 0;

    // Decide by where the flick is heading, not where the finger let go:
    // snap to whichever rest point (open or dismissed) is nearest the
    // projected landing spot.
    const offset = this.displayOffset();
    const projected = offset + project(velocity);
    const dismissDistance = Math.min(MAX_DISMISS_DISTANCE, this.offscreenOffset() / 2);
    const shouldDismiss =
      this.options.dismissible &&
      event.type === 'pointerup' &&
      offset > 0 &&
      velocity > -100 &&
      projected > dismissDistance;

    if (shouldDismiss) {
      this.dismiss(Math.max(0, velocity));
      this.callbacks.onWillDismiss();
    } else {
      this.snapBack(velocity);
    }
  }

  private cancelDrag() {
    if (this.drag?.active) this.el?.card.classList.remove('morphlet-dragging');
    this.drag = null;
  }

  private displayOffset() {
    if (this.dragOffset < 0) return -rubberBand(-this.dragOffset, 60);
    if (!this.options.dismissible) return rubberBand(this.dragOffset, 180);
    return this.dragOffset;
  }

  private applyDragOffset() {
    const offset = this.displayOffset();
    const down = Math.max(0, offset);
    const { dismissible, fadeOnDrag, backdropOpacity } = this.options;
    this.offset.set(offset);
    this.alpha.set(dismissible && fadeOnDrag ? Math.max(0, 1 - down / FADE_DISTANCE) : 1);
    if (this.stackDepth === 0) {
      const progress = Math.min(1, down / Math.max(1, this.host.h - this.y.target + 8));
      this.backdrop.set(backdropOpacity * (1 - progress));
    }
  }

  private snapBack(velocity: number) {
    this.dragOffset = 0;
    const { springs, reducedMotion } = this.options;
    const spring = reducedMotion ? withoutBounce(springs.drag) : springs.drag;
    this.offset.to(0, spring, { velocity });
    this.alpha.to(1, spring);
    if (this.stackDepth === 0) this.backdrop.to(this.options.backdropOpacity, spring);
  }

  backdropPress() {
    if (this.options.dismissible && this.state !== 'dismissing') {
      this.callbacks.onWillDismiss();
    }
  }
}

/* ------------------------------------------------------------------------
 * DOM helpers
 * ---------------------------------------------------------------------- */

function swallowNextClick(element: HTMLElement | undefined) {
  if (!element) return;
  const swallow = (event: Event) => {
    event.stopPropagation();
    event.preventDefault();
  };
  element.addEventListener('click', swallow, { capture: true, once: true });
  setTimeout(() => element.removeEventListener('click', swallow, { capture: true }), 0);
}

/**
 * Rect of an element relative to `layer` at rest: ignoring its press scale
 * and any stack transform on the tray it lives in.
 */
function restingRect(element: HTMLElement, layer: HTMLElement): DOMRect {
  const stack = element.closest<HTMLElement>('.morphlet-stack');
  const saved = {
    stack: stack?.style.transform ?? '',
    transform: element.style.transform,
    scale: element.style.scale,
    transition: element.style.transition,
  };
  if (stack) stack.style.transform = '';
  element.style.transition = 'none';
  element.style.transform = 'none';
  element.style.scale = '1';
  const rect = element.getBoundingClientRect();
  if (stack) stack.style.transform = saved.stack;
  element.style.transform = saved.transform;
  element.style.scale = saved.scale;
  void element.offsetWidth;
  element.style.transition = saved.transition;
  const base = layer.getBoundingClientRect();
  return new DOMRect(rect.left - base.left, rect.top - base.top, rect.width, rect.height);
}

/** KaizenOS: a trigger worth folding into: attached, laid out and inside the viewport. */
function isOnScreen(element: HTMLElement) {
  if (!element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
    rect.top < window.innerHeight && rect.left < window.innerWidth;
}

function cornerRadiusOf(origin: HTMLElement, frameWidth: number) {
  const width = origin.offsetWidth;
  const height = origin.offsetHeight;
  const radius = parseFloat(getComputedStyle(origin).borderTopLeftRadius) || 0;
  const scale = width > 0 ? frameWidth / width : 1;
  return Math.min(radius, Math.min(width, height) / 2) * scale;
}

type TRGBA = [number, number, number, number];

function parseColor(value: string): TRGBA | null {
  const match = value.match(/rgba?\(([^)]+)\)/);
  if (!match) return null;
  const parts = match[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
}

function toCSS([r, g, b, a]: TRGBA) {
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a})`;
}

/** The colour the origin appears to be: its fill composited over what's behind it. */
function visibleColor(origin: HTMLElement, fallback: string): string {
  const own = parseColor(getComputedStyle(origin).backgroundColor);
  if (own && own[3] >= 0.99) return toCSS(own);

  let base: TRGBA | null = null;
  for (let node = origin.parentElement; node; node = node.parentElement) {
    const color = parseColor(getComputedStyle(node).backgroundColor);
    if (color && color[3] >= 0.99) {
      base = color;
      break;
    }
  }
  if (!base) {
    const probe = document.createElement('div');
    probe.style.color = fallback;
    document.body.appendChild(probe);
    base = parseColor(getComputedStyle(probe).color) ?? [255, 255, 255, 1];
    probe.remove();
  }
  if (!own || own[3] === 0) return toCSS(base);
  const a = own[3];
  return toCSS([
    own[0] * a + base[0] * (1 - a),
    own[1] * a + base[1] * (1 - a),
    own[2] * a + base[2] * (1 - a),
    1,
  ]);
}

/** The top tray that is not already on its way out. */
export function topmostPresenter() {
  for (let i = openPresenters.length - 1; i >= 0; i--) {
    if (!openPresenters[i]!.isClosing) return openPresenters[i];
  }
  return undefined;
}
