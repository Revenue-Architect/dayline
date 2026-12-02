import { Component, createRef, type ReactNode } from 'react';

import { cx, flattenStyle, type StyleProp } from '../ui/primitives';
import { prefersReducedMotion } from './media';
import { lerp, Spring, springFromResponse, type ISpringOwner } from './springs';
import type { IPhysicalSpring, TTrayDirection, TTrayTransition } from './types';

interface IPose {
  x: number;
  y: number;
  scale: number;
  opacity: number;
  /** Gaussian blur in px; content cross-blurs as it is replaced. */
  blur: number;
}

const IDENTITY: IPose = { x: 0, y: 0, scale: 1, opacity: 1, blur: 0 };
const FADED: IPose = { x: 0, y: 0, scale: 1, opacity: 0, blur: 0 };

interface ISwitchViewProps {
  contentKey: string;
  transition: TTrayTransition;
  direction: TTrayDirection;
  spring?: IPhysicalSpring;
  duration: number;
  style?: StyleProp;
  className?: string;
  /** Style for the live wrapper that holds the current content. */
  contentStyle?: StyleProp;
  children?: ReactNode;
}

interface ICapture {
  node: HTMLElement;
  left: number;
  top: number;
  width: number;
  height: number;
  pose: IPose;
  /** Focus was inside the content being replaced. */
  hadFocus: boolean;
}

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** After content is replaced, land focus on its heading, like a new screen. */
function restoreFocusInto(container: HTMLElement) {
  const active = document.activeElement;
  if (active && active !== document.body && container.contains(active)) return;
  const target =
    container.querySelector<HTMLElement>('h1, h2, [role="heading"]') ??
    container.querySelector<HTMLElement>(FOCUSABLE) ??
    container;
  if (!target.matches(FOCUSABLE)) target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
}

/** Snapshots are copies: drop ids so labels and anchors keep pointing at the live content. */
function stripIds(node: HTMLElement) {
  node.removeAttribute('id');
  node.querySelectorAll('[id]').forEach((element) => element.removeAttribute('id'));
}

/** Moves one element between two poses on a spring, then cleans up. */
class PoseAnimation implements ISpringOwner {
  readonly progress: Spring;
  private readonly element: HTMLElement;
  private readonly from: IPose;
  private readonly toPose: IPose;

  constructor(element: HTMLElement, from: IPose, to: IPose) {
    this.element = element;
    this.from = from;
    this.toPose = to;
    this.progress = new Spring(0, 0.001, this);
  }

  current(): IPose {
    const p = this.progress.value;
    return {
      x: lerp(this.from.x, this.toPose.x, p),
      y: lerp(this.from.y, this.toPose.y, p),
      scale: lerp(this.from.scale, this.toPose.scale, p),
      opacity: Math.min(1, Math.max(0, lerp(this.from.opacity, this.toPose.opacity, p))),
      blur: Math.max(0, lerp(this.from.blur, this.toPose.blur, p)),
    };
  }

  render() {
    applyPose(this.element, this.current());
  }
}

function applyPose(element: HTMLElement, pose: IPose) {
  const isIdentity = pose.x === 0 && pose.y === 0 && pose.scale === 1;
  element.style.transform = isIdentity
    ? ''
    : `translate3d(${pose.x}px, ${pose.y}px, 0) scale(${pose.scale})`;
  element.style.opacity = pose.opacity === 1 ? '' : String(pose.opacity);
  element.style.filter = pose.blur > 0.05 ? `blur(${pose.blur}px)` : '';
}

/**
 * Web port of MorphletSwitchView. When `contentKey` changes, the outgoing
 * content is frozen as a DOM snapshot and animated out while the incoming
 * content animates in, using the same poses as the native transitions.
 */
export class SwitchView extends Component<ISwitchViewProps> {
  private container = createRef<HTMLDivElement>();
  private live = createRef<HTMLDivElement>();
  private liveAnimation: PoseAnimation | null = null;

  getSnapshotBeforeUpdate(prevProps: ISwitchViewProps): ICapture | null {
    const live = this.live.current;
    if (!live || prevProps.contentKey === this.props.contentKey) return null;
    const pose = this.liveAnimation?.progress.idle === false ? this.liveAnimation.current() : IDENTITY;
    const node = live.cloneNode(true) as HTMLElement;
    copyScrollPositions(live, node);
    stripIds(node);
    return {
      node,
      left: live.offsetLeft,
      top: live.offsetTop,
      width: live.offsetWidth,
      height: live.offsetHeight,
      pose,
      hadFocus: live.contains(document.activeElement),
    };
  }

  componentDidUpdate(_: ISwitchViewProps, __: unknown, capture: ICapture | null) {
    if (!capture) return;
    this.transition(capture);
    if (capture.hadFocus && this.live.current) restoreFocusInto(this.live.current);
  }

  componentWillUnmount() {
    this.liveAnimation?.progress.set(1);
  }

  private shift(height: number) {
    return Math.min(100, height * 0.5);
  }

  private enterPose(height: number): IPose {
    if (prefersReducedMotion()) return FADED;
    const sign = this.props.direction === 'backward' ? -1 : 1;
    const width = this.container.current?.offsetWidth ?? 0;
    switch (this.props.transition) {
      case 'morph':
        // A small sideways drift hints direction: forward comes in from
        // the trailing edge, back from the leading one.
        return { x: 18 * sign, y: -this.shift(height), scale: 1.05, opacity: 0, blur: 8 };
      case 'slide':
        return { x: width * sign, y: 0, scale: 1, opacity: 0, blur: 0 };
      case 'scale':
        return { x: 0, y: 0, scale: 0.8, opacity: 0, blur: 5 };
      default:
        return { ...FADED, blur: 3 };
    }
  }

  private exitPose(height: number): IPose {
    if (prefersReducedMotion()) return FADED;
    const sign = this.props.direction === 'backward' ? -1 : 1;
    const width = this.container.current?.offsetWidth ?? 0;
    switch (this.props.transition) {
      case 'morph':
        return { x: -18 * sign, y: this.shift(height), scale: 0.95, opacity: 0, blur: 8 };
      case 'slide':
        return { x: -width * sign, y: 0, scale: 1, opacity: 0, blur: 0 };
      case 'scale':
        return { x: 0, y: 0, scale: 0.8, opacity: 0, blur: 5 };
      default:
        return { ...FADED, blur: 3 };
    }
  }

  private transition(capture: ICapture) {
    const container = this.container.current;
    const live = this.live.current;
    if (!container || !live) return;

    const spring =
      this.props.spring ?? springFromResponse(this.props.duration, 0.7);

    const snapshot = capture.node;
    snapshot.setAttribute('aria-hidden', 'true');
    snapshot.setAttribute('inert', '');
    snapshot.classList.remove('morphlet-switch-live');
    snapshot.classList.add('morphlet-snapshot-out');
    Object.assign(snapshot.style, {
      position: 'absolute',
      left: `${capture.left}px`,
      top: `${capture.top}px`,
      width: `${capture.width}px`,
      height: `${capture.height}px`,
      margin: '0',
      pointerEvents: 'none',
    });
    container.insertBefore(snapshot, container.firstChild);
    applyPose(snapshot, capture.pose);

    const out = new PoseAnimation(snapshot, capture.pose, this.exitPose(capture.height));
    out.progress.to(1, spring).onRest(() => snapshot.remove());

    this.liveAnimation?.progress.set(1);
    const incoming = new PoseAnimation(live, this.enterPose(live.offsetHeight), IDENTITY);
    this.liveAnimation = incoming;
    incoming.render();
    incoming.progress.to(1, spring);
  }

  render() {
    const { style, className, contentStyle, children } = this.props;
    return (
      <div
        ref={this.container}
        className={cx('ml-view morphlet-switch', className)}
        style={flattenStyle(style)}
      >
        <div ref={this.live} className="ml-view morphlet-switch-live" style={flattenStyle(contentStyle)}>
          {children}
        </div>
      </div>
    );
  }
}

function copyScrollPositions(from: HTMLElement, to: HTMLElement) {
  const sources = from.querySelectorAll<HTMLElement>('[data-morphlet-scroll]');
  if (!sources.length) return;
  const targets = to.querySelectorAll<HTMLElement>('[data-morphlet-scroll]');
  sources.forEach((source, index) => {
    const target = targets[index];
    const top = source.scrollTop;
    if (!target || !top) return;
    const inner = target.firstElementChild as HTMLElement | null;
    if (inner) inner.style.transform = `translateY(${-top}px)`;
  });
}
