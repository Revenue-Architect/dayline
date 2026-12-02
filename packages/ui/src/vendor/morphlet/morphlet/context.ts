import { createContext, useContext } from 'react';

import type { ITrayContext, ITrayState } from './types';

export const TrayContext = createContext<ITrayContext | null>(null);
export const TrayBodyContext = createContext<string | undefined | null>(null);

export const useTrayContext = (component: string): ITrayContext => {
  const context = useContext(TrayContext);
  if (!context) {
    throw new Error(`<${component}> must be used within <Tray.Root>.`);
  }
  return context;
};

export const useTray = (): ITrayState => {
  const {
    open,
    setOpen,
    close,
    view,
    setView,
    goBack,
    canGoBack,
    direction,
    fullScreen,
    setFullScreen,
    setOrigin,
  } = useTrayContext('useTray');
  return {
    open,
    setOpen,
    close,
    view,
    setView,
    goBack,
    canGoBack,
    direction,
    fullScreen,
    setFullScreen,
    setOrigin,
  };
};
