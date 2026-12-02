import {
  Children,
  Fragment,
  isValidElement,
  useContext,
  useEffect,
  type ReactNode,
} from 'react';

import { View } from '../ui/primitives';
import { TrayBodyContext, TrayContext, useTrayContext } from './context';
import { resolveContentSpring } from './springs';
import { SwitchView } from './switch-view';
import type { ITrayBodyProps, ITrayMorphProps, ITrayViewProps } from './types';

const grow = { flexGrow: 1, flexShrink: 1, minHeight: 0 } as const;

export function TrayView({ name, style, fullScreen: _fullScreen, ...rest }: ITrayViewProps) {
  const activeView = useContext(TrayBodyContext);
  if (import.meta.env.DEV && activeView === null) {
    console.warn(`<Tray.View name="${name}"> must be used within <Tray.Body>.`);
  }
  if (name !== activeView) return null;
  return <View style={[grow, style]} {...rest} />;
}

function collectViews(children: ReactNode, out: ITrayViewProps[] = []) {
  Children.forEach(children, (child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return;
    if (child.type === TrayView) {
      out.push(child.props as unknown as ITrayViewProps);
    } else if (child.type === Fragment) {
      collectViews(child.props.children, out);
    }
  });
  return out;
}

export function TrayBody({ transition, duration, spring, style, children, className }: ITrayBodyProps) {
  const context = useTrayContext('Tray.Body');
  const { registerDefaultView, registerFullScreenViews } = context;

  const views = collectViews(children);
  const fallbackView = views[0]?.name;
  useEffect(() => {
    if (fallbackView !== undefined) registerDefaultView(fallbackView);
  }, [fallbackView, registerDefaultView]);

  const fullScreenKey = views
    .filter((view) => view.fullScreen)
    .map((view) => view.name)
    .join('\n');
  useEffect(() => {
    registerFullScreenViews(fullScreenKey ? fullScreenKey.split('\n') : []);
  }, [fullScreenKey, registerFullScreenViews]);

  const activeView = context.view ?? fallbackView;

  return (
    <TrayBodyContext.Provider value={activeView}>
      <SwitchView
        contentKey={activeView ?? ''}
        transition={transition ?? context.transition}
        direction={context.direction}
        duration={duration ?? context.duration}
        spring={resolveContentSpring(spring, duration, context.springs, context.duration)}
        className={className}
        style={[grow, style]}
        contentStyle={grow}
      >
        {children}
      </SwitchView>
    </TrayBodyContext.Provider>
  );
}

export function TrayMorph({ value, transition, duration, spring, style, className, children }: ITrayMorphProps) {
  const context = useContext(TrayContext);
  const rootDuration = context?.duration ?? 0.25;

  return (
    <SwitchView
      contentKey={String(value)}
      transition={transition ?? context?.transition ?? 'morph'}
      direction={context?.direction ?? 'forward'}
      duration={duration ?? rootDuration}
      spring={resolveContentSpring(spring, duration, context?.springs, rootDuration)}
      className={className}
      style={style}
      contentStyle={{ flexGrow: 1, flexShrink: 1, minHeight: 0 }}
    >
      <Fragment key={String(value)}>{children}</Fragment>
    </SwitchView>
  );
}
