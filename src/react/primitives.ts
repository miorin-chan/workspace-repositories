/**
 * Host-provided UI primitives supplied via React Context with token-styled local fallbacks.
 * Keeps `@miorin/workspace-repositories/react` independent of `@deepseek-ai/*`.
 */

import { cloneElement, createContext, createElement as h, forwardRef, useContext } from 'react'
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
}

export interface WorkspaceRepositoryPrimitives {
  Button?: unknown
  Input?: unknown
  SegmentedControl?: unknown
  StateDot?: unknown
  Tooltip?: unknown
}

export interface WorkspaceRepositoriesProviderProps {
  primitives: WorkspaceRepositoryPrimitives | null
  children?: ReactNode
}

const PrimitivesContext = createContext<WorkspaceRepositoryPrimitives | null>(null)

/** Provide host UI primitives to `<RepositoryConfigDialog>` subtrees; `null` restores local fallbacks. */
export function WorkspaceRepositoriesProvider({ primitives, children }: WorkspaceRepositoriesProviderProps) {
  return h(PrimitivesContext.Provider, { value: primitives }, children)
}

/** Read host UI primitives from React Context, letting the test override hook take precedence. */
export function useWorkspaceRepositoryPrimitives(): WorkspaceRepositoryPrimitives | null {
  const fromContext = useContext(PrimitivesContext)
  const testPrimitives = (globalThis as { __ATELIER_TEST_PRIMITIVES__?: WorkspaceRepositoryPrimitives }).__ATELIER_TEST_PRIMITIVES__
  return testPrimitives ?? fromContext
}

const isComponent = (value: unknown): boolean =>
  typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)

export interface PrimitiveButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: 'md' | 'sm'
  icon?: ReactNode
}

export const Button = forwardRef<HTMLButtonElement, PrimitiveButtonProps>(function Button(
  { variant = 'ghost', size = 'md', icon, className, children, ...rest },
  ref,
) {
  const provided = useWorkspaceRepositoryPrimitives()
  if (isComponent(provided?.Button)) {
    const Comp = provided!.Button as ForwardRefExoticComponent<PrimitiveButtonProps & RefAttributes<HTMLButtonElement>>
    return h(Comp, { ref, variant, size, icon, className, ...rest }, children)
  }
  return h(
    'button',
    { ref, type: 'button', 'data-ws-repo-fallback': '', 'data-button-variant': variant, 'data-button-size': size, className, ...rest },
    icon != null ? h('span', { className: 'ws-repo-btn-icon' }, icon) : null,
    children,
  )
})

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...rest },
  ref,
) {
  const provided = useWorkspaceRepositoryPrimitives()
  const frame = className ? `ws-repo-input ${className}` : 'ws-repo-input'
  if (isComponent(provided?.Input)) {
    const Comp = provided!.Input as ForwardRefExoticComponent<InputHTMLAttributes<HTMLInputElement> & RefAttributes<HTMLInputElement>>
    return h(Comp, { ref, className: frame, ...rest })
  }
  return h(
    'span',
    { 'data-ws-repo-fallback': '', className: `ws-repo-input-fallback ${frame}` },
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
  className?: string
}

export function SegmentedControl<Value extends string>(props: PrimitiveSegmentedControlProps<Value>) {
  const provided = useWorkspaceRepositoryPrimitives()
  if (isComponent(provided?.SegmentedControl)) {
    const Comp = provided!.SegmentedControl as ComponentType<PrimitiveSegmentedControlProps<Value>>
    return h(Comp, props)
  }
  const { id, value, options, onChange, label, disabled = false, className } = props
  const enabled = options.filter(opt => opt.disabled !== true)
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const idx = enabled.findIndex(opt => opt.value === value)
    const next = event.key === 'Home' ? enabled[0]
      : event.key === 'End' ? enabled[enabled.length - 1]
        : event.key === 'ArrowRight' || event.key === 'ArrowDown' ? enabled[(idx + 1) % enabled.length]
          : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? enabled[(idx - 1 + enabled.length) % enabled.length]
            : undefined
    if (next === undefined) return
    event.preventDefault()
    if (next.value !== value) onChange(next.value)
  }
  return h(
    'div',
    { role: 'tablist', 'aria-label': label, 'data-ws-repo-fallback': '', className: className ? `ws-repo-segmented-fallback ${className}` : 'ws-repo-segmented-fallback' },
    ...options.map(option => {
      const active = option.value === value
      return h('button', {
        key: option.value,
        id: `${id}-${option.value}`,
        type: 'button',
        role: 'tab',
        'aria-selected': active,
        tabIndex: active ? 0 : -1,
        disabled: disabled || option.disabled === true,
        onClick: () => { if (!active) onChange(option.value) },
        onKeyDown,
      }, option.label)
    }),
  )
}

export function StateDot({ state, size }: { state: StateDotState; size?: number }) {
  const provided = useWorkspaceRepositoryPrimitives()
  if (isComponent(provided?.StateDot)) {
    const Comp = provided!.StateDot as ComponentType<{ state: StateDotState; size?: number }>
    return h(Comp, { state, size })
  }
  const edge = size ?? (state === 'ongoing' ? 14 : 10)
  return h('span', {
    'data-ws-repo-fallback': '',
    'data-state': state,
    className: 'ws-repo-state-dot-fallback',
    style: { width: `${edge}px`, height: `${edge}px` },
    'aria-hidden': 'true',
  })
}

export function Tooltip({
  label,
  side = 'bottom',
  delayMs = 250,
  maxWidth,
  onlyWhenClipped,
  children,
}: {
  label?: string
  side?: TooltipSide
  delayMs?: number
  maxWidth?: number
  onlyWhenClipped?: boolean
  children?: ReactElement
}): ReactElement | null {
  const provided = useWorkspaceRepositoryPrimitives()
  if (children === undefined) return null
  if (isComponent(provided?.Tooltip)) {
    const Comp = provided!.Tooltip as ComponentType<Record<string, unknown>>
    return h(Comp, {
      label: label ?? '',
      side,
      delayMs,
      focusDelayMs: 2 ** 31 - 1,
      disabled: !label,
      portal: true,
      maxWidth,
      onlyWhenClipped,
    }, children)
  }
  return label ? cloneElement(children as ReactElement<Record<string, unknown>>, { title: label }) : children
}
