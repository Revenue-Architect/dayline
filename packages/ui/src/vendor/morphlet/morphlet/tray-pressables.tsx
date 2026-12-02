import {
  Children,
  cloneElement,
  isValidElement,
  useRef,
  type ReactElement,
  type Ref,
} from 'react';

import { Pressable } from '../ui/primitives';
import { useTrayContext } from './context';
import type { ITrayCloseProps, ITrayTriggerProps } from './types';

type TChildProps = {
  onPress?: () => void;
  ref?: Ref<HTMLElement>;
  accessibilityState?: { expanded?: boolean };
};

const assignRef = <T,>(ref: Ref<T> | undefined, value: T | null) => {
  if (typeof ref === 'function') ref(value);
  else if (ref && typeof ref === 'object') (ref as { current: T | null }).current = value;
};

function renderTrayPressable(
  { asChild, children, onPress, style, className, accessibilityLabel, disabled }: ITrayCloseProps,
  action: () => void,
  hostRef?: { current: HTMLElement | null },
  expanded?: boolean
): ReactElement {
  const handlePress = () => {
    onPress?.();
    action();
  };

  if (asChild) {
    const child = Children.only(children);
    if (!isValidElement<TChildProps>(child)) {
      throw new Error('Tray.Trigger/Tray.Close with asChild expects one element child.');
    }
    const childRef = child.props.ref;
    return cloneElement(child, {
      onPress: () => {
        child.props.onPress?.();
        handlePress();
      },
      ...(expanded !== undefined && { accessibilityState: { expanded } }),
      ...(hostRef && {
        ref: (instance: HTMLElement | null) => {
          hostRef.current = instance;
          assignRef(childRef, instance);
        },
      }),
    });
  }

  return (
    <Pressable
      ref={(instance) => {
        if (hostRef) hostRef.current = instance;
      }}
      style={style}
      className={className}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={expanded !== undefined ? { expanded } : undefined}
      disabled={disabled}
      onPress={handlePress}
    >
      {children}
    </Pressable>
  );
}

export function TrayTrigger({ morph = false, ...props }: ITrayTriggerProps) {
  const { open, setOpen, setOrigin, setAnchor } = useTrayContext('Tray.Trigger');
  const hostRef = useRef<HTMLElement | null>(null);

  return renderTrayPressable(
    props,
    () => {
      if (!open) {
        setOrigin(morph ? hostRef.current : null);
        setAnchor(hostRef.current);
      }
      setOpen(!open);
    },
    hostRef,
    open
  );
}

export function TrayClose(props: ITrayCloseProps) {
  const { close } = useTrayContext('Tray.Close');
  return renderTrayPressable(props, close);
}
