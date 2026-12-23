/** Stable error codes produced by workspace repository configuration and discovery. */
export type RepositoryConfigErrorCode =
  | 'no-cwd'
  | 'repository-config-invalid'
  | 'repository-config-conflict'
  | 'repository-config-write-failed'
  | 'repository-path-unavailable'

/** Structured error raised by workspace repository configuration and discovery operations. */
export class RepositoryConfigError extends Error {
  readonly code: RepositoryConfigErrorCode

  constructor(code: RepositoryConfigErrorCode, message: string) {
    super(message)
    this.name = 'RepositoryConfigError'
    this.code = code
  }
}

/** Narrow an unknown value to a plain record object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read the string error code carried by a caught error, when present. */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

/** Whether a caught value represents an AbortError cancellation. */
export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ('name' in error && error.name === 'AbortError') return true
  return errorCode(error) === 'ABORT_ERR'
}

/** Construct a standard DOMException AbortError. */
export function abortError(): Error {
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}
