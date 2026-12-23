/**
 * Host-provided UI primitives with token-styled local fallbacks.
 *
 * Keeps `@miorin/workspace-repositories/react` independent of `@deepseek-ai/*`
 * while letting DSH plugins plug in `@deepseek-ai/dsh-client-ui-primitives`.
 */

import {
  cloneElement,
  createElement as h,
  forwardRef,
  useEffect,
  useRef,
} from 'react'
import type {
  ButtonHTMLAttributes,
  ComponentType,
  ForwardRefExoticComponent,
  InputHTMLAttributes,
  KeyboardEvent as ReactKeyboardEvent,
  ReactElement,
  ReactNode,
  RefAttributes,
} from 'react'

export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar'
export type StateDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle'
export type TooltipSide = 'top' | 'bottom' | 'left' | 'right'

export interface SegmentedControlOption<Value extends string> {
  value: Value
  label: string
  disabled?: boolean
  title?: string
}

export interface WorkspaceRepositoryPrimitives {
  Button?: unknown
  Input?: unknown
  SegmentedControl?: unknown
  StateDot?: unknown
  Tooltip?: unknown
}

let providedPrimitives: WorkspaceRepositoryPrimitives | null = null

/** Install host UI primitives before rendering `<RepositoryConfigDialog>`; `null` restores local fallbacks. */
export function provideWorkspaceRepositoryPrimitives(primitives: WorkspaceRepositoryPrimitives | null): void {
  providedPrimitives = primitives
}

function isComponent(value: unknown): boolean {
  return typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)
}

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined }

export interface PrimitiveButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, DataAttributes {
  variant?: ButtonVariant
  size?: 'md' | 'sm'
  icon?: ReactNode
  className?: string | undefined
  children?: ReactNode
}

export const Button = forwardRef<HTMLButtonElement, PrimitiveButtonProps>(function Button(
  { variant = 'ghost', size = 'md', icon, className, children, ...rest },
  ref,
) {
  const RuntimeButton = providedPrimitives?.Button
  if (isComponent(RuntimeButton)) {
    const Component = RuntimeButton as ForwardRefExoticComponent<PrimitiveButtonProps & RefAttributes<HTMLButtonElement>>
    return h(Component, { ref, variant, size, icon, className, ...rest }, children)
  }
  return h(
    'button',
    {
      ref,
      type: 'button',
      'data-ws-repo-fallback': '',
      'data-button-variant': variant,
      'data-button-size': size,
      className,
      ...rest,
    },
    icon != null ? h('span', { className: 'ws-repo-btn-icon' }, icon) : null,
    children,
  )
})

export interface PrimitiveInputProps extends InputHTMLAttributes<HTMLInputElement>, DataAttributes {
  icon?: ReactNode
  className?: string | undefined
}

export const Input = forwardRef<HTMLInputElement, PrimitiveInputProps>(function Input(
  { icon, className, ...rest },
  ref,
) {
  const RuntimeInput = providedPrimitives?.Input
  if (isComponent(RuntimeInput)) {
    const Component = RuntimeInput as ForwardRefExoticComponent<PrimitiveInputProps & RefAttributes<HTMLInputElement>>
    return h(Component, { ref, icon, className, ...rest })
  }
  return h(
    'span',
    {
      'data-ws-repo-fallback': '',
      className: className ? `ws-repo-input-fallback ${className}` : 'ws-repo-input-fallback',
    },
    icon != null ? h('span', { className: 'ws-repo-input-icon' }, icon) : null,
    h('input', { ref, ...rest }),
  )
})

export interface PrimitiveSegmentedControlProps<Value extends string> {
  id: string
  value: Value
  options: readonly SegmentedControlOption<Value>[]
  onChange: (next: Value) => void
  label: string
  disabled?: boolean
  className?: string | undefined
}

type WalkKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'

function isWalkKey(key: string): key is WalkKey {
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown'
    || key === 'Home' || key === 'End'
}

function walkOptions<Value extends string>(
  options: readonly SegmentedControlOption<Value>[],
  from: number,
  key: WalkKey,
): SegmentedControlOption<Value> | undefined {
  const enabled = options.filter(option => option.disabled !== true)
  if (key === 'Home') return enabled[0]
  if (key === 'End') return enabled[enabled.length - 1]
  const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
  const count = options.length
  for (let offset = 1; offset < count; offset += 1) {
    const candidate = options[((from + step * offset) % count + count) % count]
    if (candidate !== undefined && candidate.disabled !== true) return candidate
  }
  return undefined
}

function FallbackSegmentedControl<Value extends string>({
  id, value, options, onChange, label, disabled = false, className,
}: PrimitiveSegmentedControlProps<Value>) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const selected = options.findIndex(option => option.value === value)

  useEffect(() => {
    const root = listRef.current
    if (root === null || typeof document === 'undefined' || !root.contains(document.activeElement)) return
    root.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus()
  }, [value])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!isWalkKey(event.key)) return
    event.preventDefault()
    const target = walkOptions(options, selected, event.key)
    if (target !== undefined && target.value !== value) onChange(target.value)
  }

  return h(
    'div',
    {
      ref: listRef,
      role: 'tablist',
      'aria-label': label,
      'data-ws-repo-fallback': '',
      className: className ? `ws-repo-segmented-fallback ${className}` : 'ws-repo-segmented-fallback',
    },
    ...options.map(option => {
      const active = option.value === value
      return h(
        'button',
        {
          key: option.value,
          id: `${id}-${option.value}`,
          type: 'button',
          role: 'tab',
          'aria-selected': active,
          'data-selected': active ? 'true' : undefined,
          'aria-controls': `${id}-${option.value}-panel`,
          tabIndex: active ? 0 : -1,
          disabled: disabled || option.disabled === true,
          title: option.title,
          onClick: () => { if (!active) onChange(option.value) },
          onKeyDown,
        },
        option.label,
      )
    }),
  )
}

export function SegmentedControl<Value extends string>(props: PrimitiveSegmentedControlProps<Value>) {
  const RuntimeControl = providedPrimitives?.SegmentedControl
  if (isComponent(RuntimeControl)) {
    const Component = RuntimeControl as ComponentType<PrimitiveSegmentedControlProps<Value>>
    return h(Component, props)
  }
  return h(FallbackSegmentedControl<Value>, props)
}

export interface PrimitiveStateDotProps {
  state: StateDotState
  size?: number | undefined
  className?: string | undefined
  appearance?: 'dot' | 'step'
}

export function StateDot({ state, size, className, appearance = 'dot' }: PrimitiveStateDotProps) {
  const RuntimeDot = providedPrimitives?.StateDot
  if (isComponent(RuntimeDot)) {
    const Component = RuntimeDot as ComponentType<PrimitiveStateDotProps>
    return h(Component, { state, size, className, appearance })
  }
  const edge = size ?? (state === 'ongoing' ? 14 : 10)
  return h('span', {
    'data-ws-repo-fallback': '',
    'data-state': state,
    className: className ? `ws-repo-state-dot-fallback ${className}` : 'ws-repo-state-dot-fallback',
    style: { width: `${edge}px`, height: `${edge}px` },
    'aria-hidden': 'true',
  })
}

export interface PrimitiveTooltipProps {
  label?: string | undefined
  side?: TooltipSide | undefined
  align?: 'center' | 'end' | undefined
  delayMs?: number | undefined
  gap?: number | undefined
  disabled?: boolean | undefined
  portal?: boolean | undefined
  maxWidth?: number | undefined
  onlyWhenClipped?: boolean | undefined
  children?: ReactElement | undefined
}

const TOOLTIP_FOCUS_DELAY_NEVER_MS = 2 ** 31 - 1

export function Tooltip({
  label,
  side = 'bottom',
  align,
  delayMs = 250,
  gap,
  disabled = false,
  portal = true,
  maxWidth,
  onlyWhenClipped,
  children,
}: PrimitiveTooltipProps): ReactElement | null {
  if (children === undefined) return null
  const RuntimeTooltip = providedPrimitives?.Tooltip
  if (isComponent(RuntimeTooltip)) {
    const Component = RuntimeTooltip as ComponentType<Record<string, unknown>>
    const hasContent = label !== undefined && label !== ''
    return h(
      Component,
      {
        label: label ?? '',
        side,
        align,
        delayMs,
        focusDelayMs: TOOLTIP_FOCUS_DELAY_NEVER_MS,
        gap,
        disabled: disabled || !hasContent,
        portal,
        maxWidth,
        onlyWhenClipped,
      },
      children,
    )
  }
  if (!label) return children
  return cloneElement(children as ReactElement<Record<string, unknown>>, { title: label })
}
