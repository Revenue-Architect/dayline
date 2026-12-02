import { cssSpring, springFromResponse } from './springs';

/**
 * Spring curves shared by CSS micro-interactions, exposed as custom
 * properties: `--spring-<name>` (easing) and `--spring-<name>-duration`.
 */
const TOKENS = {
  // Press-in is quick and firm; release overshoots a hair, like UIKit buttons.
  'press-in': springFromResponse(0.16, 1),
  'press-out': springFromResponse(0.42, 0.58),
  hover: springFromResponse(0.32, 0.82),
  toggle: springFromResponse(0.32, 0.72),
  // Digits roll in on a soft spring and leave on a quick, damped one.
  numeric: springFromResponse(0.42, 0.8),
  'numeric-out': springFromResponse(0.26, 1),
} as const;

const root = document.documentElement.style;
for (const [name, spring] of Object.entries(TOKENS)) {
  const { duration, easing } = cssSpring(spring);
  root.setProperty(`--spring-${name}`, easing);
  root.setProperty(`--spring-${name}-duration`, `${duration}ms`);
}
