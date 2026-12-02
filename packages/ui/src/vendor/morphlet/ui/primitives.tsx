import {
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
} from 'react';

/**
 * Tiny React Native-flavoured primitives for the DOM. They keep the ported
 * example code close to the original: flex-column views, style arrays and
 * press-state style callbacks.
 */

export type StyleProp =
  | CSSProperties
  | false
  | null
  | undefined
  | readonly StyleProp[];

export function flattenStyle(style: StyleProp): CSSProperties {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((item) => flattenStyle(item)));
  }
  return style as CSSProperties;
}

export function cx(...names: (string | false | null | undefined)[]) {
  return names.filter(Boolean).join(' ');
}

type TDivProps = Omit<HTMLAttributes<HTMLDivElement>, 'style'>;

export interface IViewProps extends TDivProps {
  style?: StyleProp;
  ref?: Ref<HTMLDivElement>;
}

export function View({ style, className, ref, ...rest }: IViewProps) {
  return (
    <div
      ref={ref}
      className={cx('ml-view', className)}
      style={flattenStyle(style)}
      {...rest}
    />
  );
}

type TSpanProps = Omit<HTMLAttributes<HTMLElement>, 'style'>;

export interface ITextProps extends TSpanProps {
  style?: StyleProp;
  numberOfLines?: number;
  as?: 'span' | 'h2' | 'p';
  ref?: Ref<HTMLElement>;
}

export function Text({
  style,
  className,
  numberOfLines,
  as: Tag = 'span',
  ref,
  ...rest
}: ITextProps) {
  const clamp: CSSProperties | undefined = numberOfLines
    ? {
        display: '-webkit-box',
        WebkitLineClamp: numberOfLines,
        WebkitBoxOrient: 'vertical',
        overflow: 'hidden',
      }
    : undefined;
  return (
    <Tag
      ref={ref as Ref<never>}
      className={cx('ml-text', className)}
      style={{ ...flattenStyle(style), ...clamp }}
      {...rest}
    />
  );
}

export interface IPressState {
  pressed: boolean;
}

type TButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'style' | 'children' | 'onClick'
>;

export interface IPressableProps extends TButtonProps {
  style?: StyleProp | ((state: IPressState) => StyleProp);
  children?: ReactNode | ((state: IPressState) => ReactNode);
  onPress?: () => void;
  onPressIn?: () => void;
  onPressOut?: () => void;
  accessibilityLabel?: string;
  accessibilityRole?: 'button' | 'radio';
  accessibilityState?: { selected?: boolean; expanded?: boolean };
  ref?: Ref<HTMLButtonElement>;
}

export function Pressable({
  style,
  children,
  className,
  onPress,
  onPressIn,
  onPressOut,
  accessibilityLabel,
  accessibilityRole = 'button',
  accessibilityState,
  disabled,
  ref,
  ...rest
}: IPressableProps) {
  const [pressed, setPressed] = useState(false);
  const state = { pressed };
  const resolved = typeof style === 'function' ? style(state) : style;

  const release = () => {
    if (!pressed) return;
    setPressed(false);
    onPressOut?.();
  };

  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled}
      aria-label={accessibilityLabel}
      role={accessibilityRole === 'radio' ? 'radio' : undefined}
      aria-checked={
        accessibilityRole === 'radio' ? !!accessibilityState?.selected : undefined
      }
      aria-expanded={accessibilityState?.expanded}
      data-pressed={pressed || undefined}
      className={cx('ml-view ml-pressable', className)}
      style={flattenStyle(resolved)}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0) return;
        // Shrink by about the same few points whatever the size, so wide
        // rows and small icon buttons feel equally responsive.
        const width = event.currentTarget.offsetWidth || 1;
        event.currentTarget.style.setProperty(
          '--press-scale',
          String(1 - Math.min(0.04, 12 / width))
        );
        setPressed(true);
        onPressIn?.();
      }}
      onPointerUp={release}
      onPointerLeave={release}
      onPointerCancel={release}
      onClick={() => {
        if (!disabled) onPress?.();
      }}
      {...rest}
    >
      {typeof children === 'function' ? children(state) : children}
    </button>
  );
}

export interface IScrollViewProps extends IViewProps {
  contentContainerStyle?: StyleProp;
}

/** Scrollable column. Tray drag gestures hand off to it at the top edge. */
export function ScrollView({
  style,
  contentContainerStyle,
  children,
  className,
  ...rest
}: IScrollViewProps) {
  return (
    <View
      className={cx('ml-scroll', className)}
      data-morphlet-scroll=""
      style={[{ flexGrow: 1, flexShrink: 1, overflowY: 'auto' }, style]}
      {...rest}
    >
      <View style={contentContainerStyle}>{children}</View>
    </View>
  );
}

export interface ITextInputProps {
  value: string;
  onChangeText: (value: string) => void;
  placeholder?: string;
  placeholderTextColor?: string;
  selectionColor?: string;
  multiline?: boolean;
  maxLength?: number;
  /** Multiline only. Grow with the text, then scroll past `maxHeight`. */
  autoGrow?: boolean;
  /** Tallest an `autoGrow` input gets before it scrolls, in px. Default 240. */
  maxHeight?: number;
  style?: StyleProp;
}

export function TextInput({
  value,
  onChangeText,
  placeholder,
  placeholderTextColor,
  selectionColor,
  multiline,
  maxLength,
  autoGrow,
  maxHeight = 240,
  style,
}: ITextInputProps) {
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const grows = !!multiline && !!autoGrow;

  // Measure the text at its natural height, then pin the box to it. Keyed on
  // `value`, so a draft restored or cleared from outside resizes it too. The
  // style's minHeight and the maxHeight clamp the result through CSS.
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area || !grows) return;
    area.style.height = 'auto';
    const box = getComputedStyle(area);
    // scrollHeight leaves out the border (and, for content-box, the padding).
    const chrome =
      box.boxSizing === 'border-box'
        ? area.offsetHeight - area.clientHeight
        : -(parseFloat(box.paddingTop) + parseFloat(box.paddingBottom));
    const natural = area.scrollHeight + chrome;
    area.style.height = `${natural}px`;
    area.style.overflowY = natural > maxHeight ? 'auto' : 'hidden';
  }, [value, grows, maxHeight]);

  const css = {
    ...flattenStyle(style),
    ...(grows && { maxHeight }),
    caretColor: selectionColor,
    '--placeholder': placeholderTextColor,
  } as CSSProperties;
  const shared = {
    className: 'ml-input',
    value,
    placeholder,
    maxLength,
    style: css,
    onChange: (event: { target: { value: string } }) =>
      onChangeText(event.target.value),
  };
  return multiline ? (
    <textarea ref={areaRef} rows={grows ? 1 : 3} {...shared} />
  ) : (
    <input {...shared} />
  );
}

export interface ISwitchProps {
  value: boolean;
  onValueChange: (value: boolean) => void;
  trackColor?: { true?: string; false?: string };
  accessibilityLabel?: string;
}

/** iOS-style toggle. */
export function Switch({
  value,
  onValueChange,
  trackColor,
  accessibilityLabel,
}: ISwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      aria-label={accessibilityLabel}
      className="ml-switch"
      data-on={value || undefined}
      style={
        {
          '--track-on': trackColor?.true ?? '#34C759',
          '--track-off': trackColor?.false ?? 'rgba(120, 120, 128, 0.16)',
        } as CSSProperties
      }
      onClick={() => onValueChange(!value)}
    >
      <span className="ml-switch-thumb" />
    </button>
  );
}
