import './morphlet.css';
import './tokens';
import { TrayBody, TrayMorph, TrayView } from './tray-body';
import { TrayContent } from './tray-content';
import { TrayClose, TrayTrigger } from './tray-pressables';
import { TrayRoot } from './tray-root';
import { TrayDescription, TrayFooter, TrayHeader, TrayTitle } from './tray-sections';

export const Tray = Object.assign(
  (props: Parameters<typeof TrayRoot>[0]) => TrayRoot(props),
  {
    Root: TrayRoot,
    Trigger: TrayTrigger,
    Content: TrayContent,
    Header: TrayHeader,
    Body: TrayBody,
    View: TrayView,
    Footer: TrayFooter,
    Close: TrayClose,
    Title: TrayTitle,
    Description: TrayDescription,
    Morph: TrayMorph,
  }
);

export { useTray } from './context';
export { cssSpring, springFromResponse } from './springs';
export { useIsDesktop, useReducedMotion } from './media';
export type {
  ITrayAnimation as TrayAnimation,
  ITrayBodyProps as TrayBodyProps,
  ITrayCloseProps as TrayCloseProps,
  ITrayContentProps as TrayContentProps,
  ITrayMorphProps as TrayMorphProps,
  ITrayRootProps as TrayRootProps,
  ITrayState as TrayState,
  ITrayTriggerProps as TrayTriggerProps,
  ITrayViewProps as TrayViewProps,
  TTrayAnimationPreset as TrayAnimationPreset,
  TTrayDirection as TrayDirection,
  TTrayPlacement as TrayPlacement,
  TTraySpring as TraySpring,
  TTrayTransition as TrayTransition,
} from './types';
