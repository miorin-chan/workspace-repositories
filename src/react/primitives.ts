/**
 * Host-provided UI primitives supplied via `@miorin/workbench-ui`'s shared
 * React Context with token-styled local fallbacks.
 * Keeps `@miorin/workspace-repositories/react` independent of `@deepseek-ai/*`.
 */

import {
  createScopedPrimitives,
} from '@miorin/workbench-ui/primitives'
import type {
  ButtonVariant,
  PrimitiveSegmentedControlProps,
  SegmentedControlOption,
  StateDotState,
} from '@miorin/workbench-ui/primitives'
import {
  PrimitivesProvider,
  Tooltip,
  usePrimitives,
} from '@miorin/workbench-ui/tooltip'
import type {
  TooltipSide,
  WorkbenchPrimitives,
} from '@miorin/workbench-ui/tooltip'
import type {
  ButtonHTMLAttributes,
  ForwardRefExoticComponent,
  InputHTMLAttributes,
  ReactElement,
  ReactNode,
  RefAttributes,
} from 'react'
import { createElement as h } from 'react'

export type {
  ButtonVariant,
  PrimitiveSegmentedControlProps,
  SegmentedControlOption,
  StateDotState,
  TooltipSide,
}

export interface PrimitiveButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: 'md' | 'sm'
  icon?: ReactNode
}

export interface PrimitiveInputProps extends InputHTMLAttributes<HTMLInputElement> {
  icon?: ReactNode
}

export type WorkspaceRepositoryPrimitives = WorkbenchPrimitives

export interface WorkspaceRepositoriesProviderProps {
  primitives: WorkspaceRepositoryPrimitives | null
  children?: ReactNode
}

/** Provide host UI primitives to `<RepositoryConfigDialog>` subtrees; `null` restores local fallbacks. */
export function WorkspaceRepositoriesProvider({ primitives, children }: WorkspaceRepositoriesProviderProps) {
  return h(PrimitivesProvider, { primitives }, children)
}

/** Read host UI primitives from React Context, letting test overrides take precedence. */
export function useWorkspaceRepositoryPrimitives(): WorkspaceRepositoryPrimitives | null {
  return usePrimitives()
}

const scoped = createScopedPrimitives('ws-repo', {
  inputClassName: 'ws-repo-input',
  omitSegmentedIndicator: true,
})

// Local `react` type assertions keep emitted declarations portable across symlinked `@types/react` installs.
export const Button = scoped.Button as unknown as ForwardRefExoticComponent<PrimitiveButtonProps & RefAttributes<HTMLButtonElement>>
export const Input = scoped.Input as unknown as ForwardRefExoticComponent<PrimitiveInputProps & RefAttributes<HTMLInputElement>>
export const SegmentedControl = scoped.SegmentedControl as <Value extends string>(props: PrimitiveSegmentedControlProps<Value>) => ReactElement
export const StateDot = scoped.StateDot as (props: { state: StateDotState; size?: number; className?: string; appearance?: 'dot' | 'step' }) => ReactElement
export { Tooltip }
