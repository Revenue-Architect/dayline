import type { CSSProperties, HTMLAttributes, ReactElement, ReactNode } from 'react';

import type { StyleProp } from '../ui/primitives';

export type TTrayTransition = 'morph' | 'slide' | 'fade' | 'scale';
export type TTrayDirection = 'forward' | 'backward';
export type TTrayAnimationPreset = 'default' | 'fluid' | 'smooth' | 'snappy' | 'bouncy';
export type TTrayAnimationKind =
  | 'present'
  | 'dismiss'
  | 'morph'
  | 'layout'
  | 'content'
  | 'drag';

export type TTraySpring =
  | { response?: number; dampingFraction?: number }
  | { stiffness: number; damping?: number; mass?: number };

export type TSpringResponse = readonly [response: number, dampingFraction: number];
export type TTraySpringTable = Record<TTrayAnimationKind, TSpringResponse>;

export interface IPhysicalSpring {
  mass: number;
  stiffness: number;
  damping: number;
}

export interface ITrayAnimation {
  preset?: TTrayAnimationPreset;
  present?: TTraySpring;
  dismiss?: TTraySpring;
  morph?: TTraySpring;
  layout?: TTraySpring;
  content?: TTraySpring;
  drag?: TTraySpring;
}

export type IResolvedTrayAnimation = Record<TTrayAnimationKind, IPhysicalSpring>;

export interface ITrayState {
  open: boolean;
  setOpen: (open: boolean) => void;
  close: () => void;
  view: string | undefined;
  setView: (view: string) => void;
  goBack: () => void;
  canGoBack: boolean;
  direction: TTrayDirection;
  fullScreen: boolean;
  setFullScreen: (fullScreen: boolean) => void;
  /**
   * Retarget the element the tray folds back into on close, e.g. when one
   * tray serves several triggers and the user moves between them.
   */
  setOrigin: (origin: HTMLElement | null) => void;
}

export interface ITrayContext extends ITrayState {
  transition: TTrayTransition;
  duration: number;
  springs: IResolvedTrayAnimation;
  registerDefaultView: (view: string) => void;
  registerFullScreenViews: (names: string[]) => void;
  onDidClose: () => void;
  origin: HTMLElement | null;
  /** The trigger that last opened the tray, used by `anchor` placement. */
  anchor: HTMLElement | null;
  setAnchor: (anchor: HTMLElement | null) => void;
}

export interface ITrayRootProps {
  children?: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  view?: string;
  defaultView?: string;
  onViewChange?: (view: string) => void;
  resetOnClose?: boolean;
  transition?: TTrayTransition;
  duration?: number;
  animation?: TTrayAnimationPreset | ITrayAnimation;
  /**
   * KaizenOS: controlled origin, for trays opened without a Tray.Trigger (a
   * shortcut or an app event). The tray grows out of it and folds back into it.
   */
  origin?: HTMLElement | null;
}

type TDivProps = Omit<HTMLAttributes<HTMLDivElement>, 'style' | 'children'>;

export interface ITraySectionProps extends TDivProps {
  style?: StyleProp;
  children?: ReactNode;
}

export interface ITrayTextProps {
  style?: StyleProp;
  numberOfLines?: number;
  children?: ReactNode;
  className?: string;
}

export interface ITrayCloseProps {
  asChild?: boolean;
  children?: ReactNode | ReactElement;
  style?: StyleProp;
  className?: string;
  onPress?: () => void;
  accessibilityLabel?: string;
  disabled?: boolean;
}

export interface ITrayTriggerProps extends ITrayCloseProps {
  /** Grow the tray out of the trigger and fold it back on close. */
  morph?: boolean;
}

/**
 * Where the tray rests. `auto` floats at the bottom on phones and tablets
 * and becomes a centred panel on desktop (or `desktopPlacement`).
 */
export type TTrayPlacement = 'auto' | 'bottom' | 'center' | 'anchor';

export interface ITrayContentProps extends TDivProps {
  children?: ReactNode;
  placement?: TTrayPlacement;
  /** Used when `placement` is `auto` on desktop. `anchor` pops out next to the trigger. */
  desktopPlacement?: 'center' | 'anchor';
  style?: StyleProp;
  backgroundColor?: string;
  cornerRadius?: number;
  horizontalInset?: number;
  bottomOffset?: number;
  topInset?: number;
  maxWidth?: number;
  backdropColor?: string;
  backdropOpacity?: number;
  dismissible?: boolean;
  draggable?: boolean;
  fadeOnDrag?: boolean;
  fullScreen?: boolean;
  /** Push the tray below back, like an iOS sheet stack. */
  stack?: boolean;
  /** Close on the browser's Back button (adds a history entry while open). Default true. */
  closeOnBrowserBack?: boolean;
  /** Show a grab handle. Defaults to on for draggable bottom sheets. */
  grabber?: boolean;
  onDidPresent?: () => void;
  onDidDismiss?: () => void;
  /** KaizenOS: appear and leave with no animation (keyboard shortcuts). */
  instant?: boolean;
  /** KaizenOS: content resizes snap instead of springing (results changing while typing). */
  snapLayout?: boolean;
}

export interface ITrayBodyProps extends ITraySectionProps {
  transition?: TTrayTransition;
  duration?: number;
  spring?: TTraySpring;
}

export interface ITrayViewProps extends ITraySectionProps {
  name: string;
  fullScreen?: boolean;
}

export interface ITrayMorphProps extends ITraySectionProps {
  value: string | number | boolean;
  transition?: TTrayTransition;
  duration?: number;
  spring?: TTraySpring;
}

export type TCSS = CSSProperties;
