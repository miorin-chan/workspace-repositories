/** Pure POSIX-normalized path validators and helpers shared across Node and React. */

/** Control characters (including NUL) never belong in a configured path. */
const CONTROL = /[\u0000-\u001f\u007f]/u

/** A Windows drive prefix would escape a relative path. */
const DRIVE_PREFIX = /^[A-Za-z]:/u

/**
 * Accept one workspace-relative path.
 *
 * Rejects absolute paths, backslashes, empty segments, `.` and `..` segments,
 * a leading `-`, and control characters or NUL.
 */
export function validateRelPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  if (value.includes('\\')) return undefined
  if (value.startsWith('-')) return undefined
  if (value.startsWith('/') || DRIVE_PREFIX.test(value)) return undefined
  if (CONTROL.test(value)) return undefined
  const parts = value.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) return undefined
  return parts.join('/')
}

/** Accept one workspace-relative repository path, allowing `"."` for the workspace root itself. */
export function validateRepoPath(value: unknown): string | undefined {
  return value === '.' ? '.' : validateRelPath(value)
}

/** Extract the final path segment for display as a repository name. */
export function repositoryName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, '')
  const name = trimmed.split(/[\\/]/u).pop()
  return name === undefined || name === '' ? path : name
}

/**
 * Normalize one repository path to its preference key relative to `cwd`:
 * `"."` when equal to `cwd`, POSIX relative path when inside `cwd`, else normalized input.
 */
export function repositoryKey(cwd: string | null | undefined, path: string): string {
  const root = cwd?.replaceAll('\\', '/').replace(/\/+$/u, '')
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/u, '')
  if (root === undefined || root === '') return normalized
  if (normalized === root) return '.'
  return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized
}

/** Return the POSIX parent directory of a validated relative path, or `""` for depth-1 paths. */
export function parentRelPath(relPath: string): string {
  const slash = relPath.lastIndexOf('/')
  return slash < 0 ? '' : relPath.slice(0, slash)
}

/** Whether `relPath` is equal to `dir` or a direct child of `dir`. */
export function isDirectChildOfRelDir(dir: string, relPath: string): boolean {
  if (relPath === dir) return true
  if (!relPath.startsWith(`${dir}/`)) return false
  return !relPath.slice(dir.length + 1).includes('/')
}
