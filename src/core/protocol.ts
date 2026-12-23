/** Pure protocol shapes shared between `@miorin/workspace-repositories/node` and `/react`. */

import type { DiscoveryTruncation, RepositoryLimit } from './limits.js'
import { UNLISTED_GROUP_MIN_COUNT } from './limits.js'
import { parentRelPath } from './paths.js'

/** Supported version control backends. */
export type VcsBackendId = 'git' | 'jujutsu'

/** Markers discovery tests in precedence order (colocated Jujutsu wins by default). */
export const VCS_MARKERS: readonly { readonly vcs: VcsBackendId; readonly marker: string }[] = Object.freeze([
  Object.freeze({ vcs: 'jujutsu', marker: '.jj' }),
  Object.freeze({ vcs: 'git', marker: '.git' }),
])

/** Where one discovered repository originated. */
export interface RepositorySource {
  kind: 'default' | 'repository' | 'directory'
  path?: string
}

/** One configured path and whether it is currently available on disk. */
export interface ConfigPathEntry {
  path: string
  available: boolean
}

/** One per-repository backend preference stored in `.dsh/repositories.json`. */
export interface BackendPreference {
  path: string
  vcs: VcsBackendId
}

/** One configured backend preference with live marker availability. */
export interface ConfigBackendEntry {
  path: string
  vcs: string
  available: boolean
}

/** Discovery rules persisted in `<workspace>/.dsh/repositories.json`. */
export interface RepositoriesRules {
  scanDirectories: readonly string[]
  repositories: readonly string[]
  repositoryLimit: RepositoryLimit
  backends: readonly BackendPreference[]
}

/** Described `.dsh/repositories.json` state returned to configuration editors. */
export interface RepositoriesConfigDescription {
  scanDirectories: ConfigPathEntry[]
  repositories: ConfigPathEntry[]
  repositoryLimit: RepositoryLimit
  backends: ConfigBackendEntry[]
  revision: string
  error?: string
}

/** Save payload accepted by `saveRepositoriesConfig` and `RepositoryConfigApi.saveConfig`. */
export interface SaveRepositoriesPayload {
  scanDirectories: string[]
  repositories: string[]
  repositoryLimit: RepositoryLimit
  backends: Array<{ path: string; vcs: string }>
}

/** One repository discovered inside or enclosing the workspace directory. */
export interface DiscoveredWorkspaceRepository {
  path: string
  name: string
  /** Whether this is the nearest repository enclosing the workspace directory. */
  enclosing: boolean
  /** Selected backend id after applying `backends` preference or marker precedence. */
  vcs: string | undefined
  /** Every backend whose marker is present, in precedence order. */
  availableVcs: string[]
  /** Discovery sources that produced this repository. */
  sources: RepositorySource[]
  /** True when filesystem metadata identifies a linked Git worktree or linked Jujutsu workspace. */
  linkedWorktree?: boolean
  /** Canonical common store path resolved purely from filesystem metadata, when readable. */
  commonDir?: string
}

/** Result of discovering workspace repositories. */
export interface WorkspaceRepositoryListing {
  repositories: DiscoveredWorkspaceRepository[]
  truncation: DiscoveryTruncation | null
  unlistedHint: string[]
  cwd: string
  configRevision: string
  configError?: string
}

/** One repository a rule preview would contribute, named relative to the workspace root. */
export interface PreviewRepository {
  path: string
  name: string
  vcs: string | undefined
  availableVcs: string[]
}

/** Preview answer for one candidate scan directory or exact repository path. */
export interface RepositoryPreviewAnswer {
  repositories: PreviewRepository[]
  truncated: boolean
}

/** One unlisted repository root found outside current discovery rules. */
export interface UnlistedRoot {
  path: string
  vcs: string
}

/** One parent directory holding multiple direct-child unlisted repositories. */
export interface UnlistedDirectoryGroup {
  /** Workspace-relative path of the container directory (suitable for `scanDirectories`). */
  path: string
  /** Number of direct-child unlisted repositories inside this container. */
  count: number
  /** Direct-child unlisted repositories inside this container. */
  roots: UnlistedRoot[]
}

/** Result of an on-demand manual unlisted repository scan. */
export interface UnlistedScanResult {
  /** All unlisted repository roots found, relative to the workspace root. */
  roots: UnlistedRoot[]
  /** Container directories holding multiple direct-child unlisted roots. */
  directories: UnlistedDirectoryGroup[]
  truncated: boolean
}

/** Result of the ultra-lightweight depth-2 unlisted repository hint probe. */
export interface UnlistedHint {
  /** Depth-1 container directories containing at least one unlisted depth-2 repository. */
  directories: string[]
}

/**
 * Group unlisted roots by their immediate parent directory.
 *
 * Any parent directory with at least {@link UNLISTED_GROUP_MIN_COUNT} direct-child
 * unlisted roots becomes a container suggestion for `scanDirectories`; all remaining
 * roots stay in `standalone`.
 */
export function groupUnlistedRoots(
  roots: readonly UnlistedRoot[],
  minGroupSize: number = UNLISTED_GROUP_MIN_COUNT,
): { directories: UnlistedDirectoryGroup[]; standalone: UnlistedRoot[] } {
  const byParent = new Map<string, UnlistedRoot[]>()
  const standalone: UnlistedRoot[] = []

  for (const root of roots) {
    const parent = parentRelPath(root.path)
    if (parent === '') {
      standalone.push(root)
      continue
    }
    const list = byParent.get(parent)
    if (list === undefined) byParent.set(parent, [root])
    else list.push(root)
  }

  const directories: UnlistedDirectoryGroup[] = []
  for (const [path, grouped] of byParent.entries()) {
    if (grouped.length >= minGroupSize) {
      directories.push({
        path,
        count: grouped.length,
        roots: [...grouped].sort((a, b) => a.path.localeCompare(b.path)),
      })
    } else {
      standalone.push(...grouped)
    }
  }

  directories.sort((a, b) => (b.count - a.count) || a.path.localeCompare(b.path))
  standalone.sort((a, b) => a.path.localeCompare(b.path))
  return { directories, standalone }
}
