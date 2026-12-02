import { useCallback, useMemo, useRef, useState } from 'react';

import { TrayContext } from './context';
import { resolveAnimation } from './springs';
import type { ITrayContext, ITrayRootProps, TTrayDirection } from './types';

interface INavigation {
  history: string[];
  direction: TTrayDirection;
}

const navigate = (navigation: INavigation, view: string): INavigation => {
  const { history } = navigation;
  if (history[history.length - 1] === view) return navigation;
  if (history.length > 1 && history[history.length - 2] === view) {
    return { history: history.slice(0, -1), direction: 'backward' };
  }
  return { history: [...history, view], direction: 'forward' };
};

const initialNavigation = (view: string | undefined): INavigation => ({
  history: view !== undefined ? [view] : [],
  direction: 'forward',
});

function useControllableState<T>(
  prop: T | undefined,
  defaultProp: T,
  onChange: ((value: T) => void) | undefined
): [T, (value: T) => void] {
  const [uncontrolled, setUncontrolled] = useState<T>(defaultProp);
  const isControlled = prop !== undefined;
  const value = isControlled ? prop : uncontrolled;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const valueRef = useRef(value);
  valueRef.current = value;

  const setValue = useCallback(
    (next: T) => {
      if (Object.is(next, valueRef.current)) return;
      valueRef.current = next;
      if (!isControlled) setUncontrolled(next);
      onChangeRef.current?.(next);
    },
    [isControlled]
  );
  return [value, setValue];
}

export function TrayRoot({
  children,
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  view: viewProp,
  defaultView,
  onViewChange,
  resetOnClose = true,
  transition = 'morph',
  duration = 0.25,
  animation,
  origin: originProp,
}: ITrayRootProps) {
  const [open, setOpen] = useControllableState(openProp, defaultOpen, onOpenChange);

  const [registeredView, setRegisteredView] = useState<string>();
  const initialView = defaultView ?? viewProp ?? registeredView;

  const [navigation, setNavigation] = useState<INavigation>(() =>
    initialNavigation(initialView)
  );

  const top = navigation.history[navigation.history.length - 1];
  if (viewProp !== undefined && viewProp !== top) {
    setNavigation(navigate(navigation, viewProp));
  } else if (top === undefined && initialView !== undefined) {
    setNavigation(initialNavigation(initialView));
  }

  const view = viewProp ?? top;
  const isViewControlled = viewProp !== undefined;

  const onViewChangeRef = useRef(onViewChange);
  onViewChangeRef.current = onViewChange;

  const setView = useCallback((next: string) => {
    setNavigation((current) => navigate(current, next));
    onViewChangeRef.current?.(next);
  }, []);

  const goBack = useCallback(() => {
    const previous = navigation.history[navigation.history.length - 2];
    if (previous !== undefined) setView(previous);
  }, [navigation, setView]);

  const registerDefaultView = useCallback((name: string) => {
    setRegisteredView((current) => current ?? name);
  }, []);

  const [originState, setOrigin] = useState<HTMLElement | null>(null);
  const origin = originProp !== undefined ? originProp : originState;
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  const [fullScreenRequested, setFullScreen] = useState(false);
  const [fullScreenViews, setFullScreenViews] = useState<string[]>([]);
  const registerFullScreenViews = useCallback((names: string[]) => {
    setFullScreenViews((current) =>
      current.join('\n') === names.join('\n') ? current : names
    );
  }, []);
  const fullScreen =
    fullScreenRequested || (view !== undefined && fullScreenViews.includes(view));

  const onDidClose = useCallback(() => {
    setOrigin(null);
    setFullScreen(false);
    if (!resetOnClose || initialView === undefined) return;
    setNavigation(initialNavigation(initialView));
    if (isViewControlled && viewProp !== initialView) {
      onViewChangeRef.current?.(initialView);
    }
  }, [resetOnClose, initialView, isViewControlled, viewProp]);

  const close = useCallback(() => setOpen(false), [setOpen]);

  const animationKey = JSON.stringify(animation ?? null);
  const springs = useMemo(
    () => resolveAnimation(JSON.parse(animationKey) ?? undefined, duration),
    [animationKey, duration]
  );

  const value = useMemo<ITrayContext>(
    () => ({
      open,
      setOpen,
      close,
      view,
      setView,
      goBack,
      canGoBack: navigation.history.length > 1,
      direction: navigation.direction,
      fullScreen,
      setFullScreen,
      transition,
      duration,
      springs,
      registerDefaultView,
      registerFullScreenViews,
      onDidClose,
      origin,
      setOrigin,
      anchor,
      setAnchor,
    }),
    [
      open,
      setOpen,
      close,
      view,
      setView,
      goBack,
      navigation,
      fullScreen,
      transition,
      duration,
      springs,
      registerDefaultView,
      registerFullScreenViews,
      onDidClose,
      origin,
      anchor,
    ]
  );

  return <TrayContext.Provider value={value}>{children}</TrayContext.Provider>;
}
