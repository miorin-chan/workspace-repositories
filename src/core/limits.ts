/** Maximum number of entries in each repository discovery path list. */
export const REPOSITORY_CONFIG_PATH_MAX = 50

/** Repositories one discovery lists when the configuration names no limit. */
export const REPOSITORY_LIMIT_DEFAULT = 50

/**
 * Top-level directories one discovery checks for a repository marker.
 *
 * This bound holds whatever the repository limit is, so it is also the largest
 * numeric limit: top-level discovery can never list more repositories than it checks.
 */
export const DIRECTORY_CHECK_MAX = 1000

/**
 * Separate bounded directory-check budget for recursive depth-1 expansion inside
 * already-discovered repositories, so nested inspection never starves top-level rules.
 */
export const NESTED_DIRECTORY_CHECK_MAX = 4000

/** Maximum recursive depth when chaining direct-child repositories inside repositories. */
export const NESTED_MAX_DEPTH = 16

/**
 * Per-directory direct candidate-subdirectory cap for automatic `cwd` discovery
 * and depth-2 hint container probing. Exceeding this threshold skips automatic
 * marker checks on that directory (manual rules and deep scans stay available).
 */
export const AUTO_DIR_CHILDREN_MAX = 128

/**
 * Per-directory direct candidate-subdirectory cap when automatically expanding
 * depth-1 nested repositories inside an already-discovered repository.
 */
export const NESTED_DIR_CHILDREN_MAX = 64

/** Maximum depth-1 container directories inspected by the ultra-light unlisted hint probe. */
export const UNLISTED_HINT_CONTAINER_MAX = 32

/** Maximum total marker checks executed by the ultra-light unlisted hint probe. */
export const UNLISTED_HINT_CHECK_MAX = 256

/** Maximum directory depth for on-demand manual unlisted repository scans. */
export const UNLISTED_SCAN_DEPTH = 6

/** Maximum directories listed during one on-demand manual unlisted repository scan. */
export const UNLISTED_SCAN_DIRECTORY_MAX = 20_000

/** Maximum unlisted repositories collected during one on-demand manual scan. */
export const UNLISTED_SCAN_REPOSITORY_MAX = 500

/** Minimum direct-child unlisted repositories needed to suggest a parent as a scan directory. */
export const UNLISTED_GROUP_MIN_COUNT = 2

/** How many repositories one discovery may list. */
export type RepositoryLimit = number | 'unlimited'

/** The bound that stopped one discovery before it listed every repository. */
export type DiscoveryTruncation = 'repository-limit' | 'directory-limit'

/** Parse a repository limit; `undefined` when the value is neither a count in range nor `"unlimited"`. */
export function parseRepositoryLimit(value: unknown): RepositoryLimit | undefined {
  if (value === 'unlimited') return value
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= DIRECTORY_CHECK_MAX
    ? value as number
    : undefined
}

/** Read the truncation a listing reports; anything else means the list is complete. */
export function parseDiscoveryTruncation(value: unknown): DiscoveryTruncation | null {
  return value === 'repository-limit' || value === 'directory-limit' ? value : null
}
