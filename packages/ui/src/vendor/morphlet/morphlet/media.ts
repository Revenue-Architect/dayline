import { useSyncExternalStore } from 'react';

// Dayline: reduced motion follows the OS query only (Dayline has no in-app motion setting yet).

/** Wide window with a mouse or trackpad: trays float as panels. */
const DESKTOP_QUERY = '(min-width: 768px) and (hover: hover) and (pointer: fine)';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

// KaizenOS: tolerate environments without matchMedia (jsdom).
const matches = (query: string) =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;

const subscribeTo = (query: string) => (callback: () => void) => {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const media = window.matchMedia(query);
  media.addEventListener('change', callback);
  return () => media.removeEventListener('change', callback);
};

const subscribeDesktop = subscribeTo(DESKTOP_QUERY);
const subscribeOsReducedMotion = subscribeTo(REDUCED_MOTION_QUERY);
const subscribeReducedMotion = subscribeOsReducedMotion;

export const isDesktop = () => matches(DESKTOP_QUERY);
export const prefersReducedMotion = () => matches(REDUCED_MOTION_QUERY);

export function useIsDesktop() {
  return useSyncExternalStore(subscribeDesktop, isDesktop, () => false);
}

export function useReducedMotion() {
  return useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, () => false);
}
