import { useId } from 'react';

import { cx, Text, View } from '../ui/primitives';
import type { ITraySectionProps, ITrayTextProps } from './types';

const section = { flexShrink: 0, zIndex: 1 } as const;

export function TrayHeader({ style, ...rest }: ITraySectionProps) {
  return <View className="morphlet-header" style={[section, style]} {...rest} />;
}

export function TrayFooter({ style, ...rest }: ITraySectionProps) {
  return <View className="morphlet-footer" style={[section, style]} {...rest} />;
}

/** The tray's accessible name: the dialog is labelled by its first title. */
export function TrayTitle({ className, ...props }: ITrayTextProps) {
  const id = useId();
  return <Text as="h2" id={id} className={cx('morphlet-title', className)} {...props} />;
}

export function TrayDescription(props: ITrayTextProps) {
  return <Text as="p" {...props} />;
}
