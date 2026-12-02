import type {
  IPhysicalSpring,
  IResolvedTrayAnimation,
  ITrayAnimation,
  TSpringResponse,
  TTrayAnimationPreset,
  TTraySpring,
  TTraySpringTable,
} from './types';

/* ---------------------------------------------------------------------------
 * Presets. Same tables and conversions as morphlet's animation.utils.ts, so a
 * `{ response, dampingFraction }` pair behaves like SwiftUI's spring.
 * ------------------------------------------------------------------------- */

export const CONTENT_DAMPING_FRACTION = 0.7;

const ANIMATION_PRESET_TABLES: Record<
  Exclude<TTrayAnimationPreset, 'default'>,
  TTraySpringTable
> = {
  // Apple's guidance: settle without overshoot on taps; keep a little
  // bounce only for drag releases, where the gesture carried momentum.
  fluid: {
    present: [0.42, 1],
    dismiss: [0.32, 1],
    morph: [0.48, 1],
    layout: [0.36, 1],
    content: [0.3, 1],
    drag: [0.3, 0.8],
  },
  smooth: {
    present: [0.5, 1],
    dismiss: [0.4, 1],
    morph: [0.55, 1],
    layout: [0.45, 1],
    content: [0.4, 1],
    drag: [0.35, 1],
  },
  snappy: {
    present: [0.3, 0.85],
    dismiss: [0.28, 1],
    morph: [0.38, 0.9],
    layout: [0.3, 0.9],
    content: [0.22, 0.85],
    drag: [0.25, 0.8],
  },
  bouncy: {
    present: [0.45, 0.62],
    dismiss: [0.35, 0.9],
    morph: [0.55, 0.68],
    layout: [0.4, 0.65],
    content: [0.32, 0.6],
    drag: [0.35, 0.55],
  },
};

const defaultSpringTable = (duration: number): TTraySpringTable => ({
  present: [0.4, 0.75],
  dismiss: [0.35, 1],
  morph: [0.5, 0.86],
  layout: [duration * 1.2, 0.8],
  content: [duration, CONTENT_DAMPING_FRACTION],
  drag: [0.3, 0.7],
});

/** KaizenOS: tray motion runs faster than morphlet's defaults (same curves, shorter response): 0.7, then 15% faster again (2026-11-23). */
const SPEED = 0.7 * 0.85;

export const springFromResponse = (
  response: number,
  dampingFraction: number
): IPhysicalSpring => {
  const r = Math.max(response * SPEED, 0.01);
  return {
    mass: 1,
    stiffness: Math.pow((2 * Math.PI) / r, 2),
    damping: (4 * Math.PI * dampingFraction) / r,
  };
};

export const withoutBounce = (spring: IPhysicalSpring): IPhysicalSpring => ({
  ...spring,
  damping: Math.max(spring.damping, 2 * Math.sqrt(spring.stiffness * spring.mass)),
});

export const resolveSpring = (
  spring: TTraySpring | undefined,
  fallback: TSpringResponse
): IPhysicalSpring => {
  if (!spring) return springFromResponse(fallback[0], fallback[1]);
  if ('stiffness' in spring && spring.stiffness !== undefined) {
    const mass = spring.mass ?? 1;
    // KaizenOS: the same SPEED for physical springs (stiffness / SPEED², damping / SPEED).
    const stiffness = spring.stiffness / (SPEED * SPEED);
    const damping = (spring.damping ?? 2 * 0.8 * Math.sqrt(spring.stiffness * mass)) / SPEED;
    return { mass, stiffness, damping };
  }
  const swiftUI = spring as { response?: number; dampingFraction?: number };
  return springFromResponse(
    swiftUI.response ?? fallback[0],
    swiftUI.dampingFraction ?? fallback[1]
  );
};

export const resolveAnimation = (
  animation: TTrayAnimationPreset | ITrayAnimation | undefined,
  duration: number
): IResolvedTrayAnimation => {
  const config: ITrayAnimation =
    typeof animation === 'string' ? { preset: animation } : (animation ?? {});
  const preset = config.preset ?? 'default';
  const table =
    preset === 'default' ? defaultSpringTable(duration) : ANIMATION_PRESET_TABLES[preset];
  return {
    present: resolveSpring(config.present, table.present),
    dismiss: resolveSpring(config.dismiss, table.dismiss),
    morph: resolveSpring(config.morph, table.morph),
    layout: resolveSpring(config.layout, table.layout),
    content: resolveSpring(config.content, table.content),
    drag: resolveSpring(config.drag, table.drag),
  };
};

export const resolveContentSpring = (
  spring: TTraySpring | undefined,
  duration: number | undefined,
  rootSprings: IResolvedTrayAnimation | undefined,
  rootDuration: number
): IPhysicalSpring => {
  if (spring) {
    return resolveSpring(spring, [duration ?? rootDuration, CONTENT_DAMPING_FRACTION]);
  }
  if (duration !== undefined) {
    return springFromResponse(duration, CONTENT_DAMPING_FRACTION);
  }
  return rootSprings?.content ?? springFromResponse(rootDuration, CONTENT_DAMPING_FRACTION);
};

/* ---------------------------------------------------------------------------
 * Spring engine. One shared requestAnimationFrame loop steps every active
 * spring with small fixed substeps, then lets each owner write its styles
 * once per frame. Retargeting keeps velocity, so animations interrupt cleanly.
 * ------------------------------------------------------------------------- */

const STEP = 1 / 1000;
const MAX_FRAME = 1 / 30;

export interface ISpringOwner {
  render(): void;
}

type TRest = () => void;

export class Spring {
  value: number;
  velocity = 0;
  target: number;
  config: IPhysicalSpring = springFromResponse(0.3, 1);
  private readonly precision: number;
  private readonly owner?: ISpringOwner;
  private delay = 0;
  private rest: TRest[] = [];

  constructor(value: number, precision: number, owner?: ISpringOwner) {
    this.value = value;
    this.target = value;
    this.precision = precision;
    this.owner = owner;
  }

  get idle() {
    return !ticker.has(this);
  }

  /** Animate toward `target`. Keeps the current velocity unless one is given. */
  to(
    target: number,
    config: IPhysicalSpring,
    options: { velocity?: number; delay?: number } = {}
  ): this {
    this.target = target;
    this.config = config;
    this.delay = options.delay ?? 0;
    if (options.velocity !== undefined) this.velocity = options.velocity;
    if (this.isSettled() && this.delay === 0) {
      this.finish();
    } else {
      ticker.add(this);
    }
    return this;
  }

  /** Jump to a value with no animation. Pending rest callbacks are dropped. */
  set(value: number): this {
    this.value = value;
    this.target = value;
    this.velocity = 0;
    this.delay = 0;
    this.rest = [];
    ticker.delete(this);
    this.owner?.render();
    return this;
  }

  /** Called once when the spring next comes to rest. */
  onRest(callback: TRest): this {
    if (this.idle) {
      callback();
    } else {
      this.rest.push(callback);
    }
    return this;
  }

  step(dt: number): boolean {
    if (this.delay > 0) {
      this.delay -= dt;
      if (this.delay > 0) return false;
      dt = -this.delay;
      this.delay = 0;
    }
    const { stiffness, damping, mass } = this.config;
    for (let elapsed = 0; elapsed < dt; elapsed += STEP) {
      const h = Math.min(STEP, dt - elapsed);
      const force = -stiffness * (this.value - this.target) - damping * this.velocity;
      this.velocity += (force / mass) * h;
      this.value += this.velocity * h;
    }
    if (this.isSettled()) {
      this.finish();
      return true;
    }
    return false;
  }

  /** @internal */
  touch() {
    this.owner?.render();
  }

  private isSettled() {
    return (
      Math.abs(this.value - this.target) < this.precision &&
      Math.abs(this.velocity) < this.precision * 20
    );
  }

  private finish() {
    this.value = this.target;
    this.velocity = 0;
    ticker.delete(this);
    this.owner?.render();
    const callbacks = this.rest;
    this.rest = [];
    callbacks.forEach((callback) => callback());
  }
}

class Ticker {
  private springs = new Set<Spring>();
  private frame = 0;
  private last = 0;

  has(spring: Spring) {
    return this.springs.has(spring);
  }

  add(spring: Spring) {
    this.springs.add(spring);
    if (!this.frame) {
      this.last = performance.now();
      this.frame = requestAnimationFrame(this.tick);
    }
  }

  delete(spring: Spring) {
    this.springs.delete(spring);
  }

  private tick = (now: number) => {
    const dt = Math.min(MAX_FRAME, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    const owners = new Set<Spring>();
    for (const spring of [...this.springs]) {
      if (!this.springs.has(spring)) continue;
      const done = spring.step(dt);
      if (!done) owners.add(spring);
    }
    owners.forEach((spring) => spring.touch());
    this.frame = this.springs.size ? requestAnimationFrame(this.tick) : 0;
  };
}

const ticker = new Ticker();

/** Fires `callback` once every spring in the list is at rest. */
export function whenAllRest(springs: Spring[], callback: () => void) {
  let pending = springs.length;
  if (pending === 0) {
    callback();
    return;
  }
  springs.forEach((spring) =>
    spring.onRest(() => {
      pending -= 1;
      if (pending === 0) callback();
    })
  );
}

export const lerp = (from: number, to: number, progress: number) =>
  from + (to - from) * progress;

/**
 * Samples a physical spring into a CSS `linear()` easing, for small UI bits
 * that only need a fire-and-forget CSS transition.
 */
export function cssSpring(config: IPhysicalSpring): { duration: number; easing: string } {
  const { stiffness, damping, mass } = config;
  let x = 0;
  let v = 0;
  const dt = 1 / 600;
  const samples: number[] = [0];
  let time = 0;
  let still = 0;
  // Stop once the curve has stayed at rest for three samples (~50 ms).
  while (time < 3 && still < 3) {
    for (let i = 0; i < 10; i++) {
      const force = -stiffness * (x - 1) - damping * v;
      v += (force / mass) * dt;
      x += v * dt;
      time += dt;
    }
    samples.push(x);
    still = Math.abs(1 - x) < 0.001 && Math.abs(v) < 0.02 ? still + 1 : 0;
  }
  samples.push(1);
  const points = samples.map((value) => Number(value.toFixed(4))).join(', ');
  return { duration: Math.round(time * 1000), easing: `linear(${points})` };
}
