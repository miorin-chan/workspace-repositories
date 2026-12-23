/**
 * Reading and atomic version-guarded writing of `<workspace>/.dsh/repositories.json`.
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { errorCode, isAbortError, isRecord, RepositoryConfigError } from '../core/errors.js'
import {
  parseRepositoryLimit,
  REPOSITORY_CONFIG_PATH_MAX,
  REPOSITORY_LIMIT_DEFAULT,
} from '../core/limits.js'
import type { RepositoryLimit } from '../core/limits.js'
import { validateRelPath, validateRepoPath } from '../core/paths.js'
import type { BackendPreference, RepositoriesRules, VcsBackendId } from '../core/protocol.js'
import type { WorkspaceFileSystem, WorkspaceFsInfo, WorkspaceFsTarget, WorkspaceFsVersion, WorkspaceFsWriteIntent } from './fs.js'
import { sameRepoPath } from './fs.js'

const MAX_BYTES = 64 * 1024
const BACKENDS = new Set<VcsBackendId>(['git', 'jujutsu'])
const CONFIG_INVALID = 'repository-config-invalid'

/** Relative directory and filename of the shared workspace repository config. */
export const REPOSITORIES_CONFIG_DIR = '.dsh'
export const REPOSITORIES_CONFIG_FILE = 'repositories.json'

/** Default empty discovery rules. */
export const DEFAULT_REPOSITORIES_RULES: RepositoriesRules = Object.freeze({
  scanDirectories: Object.freeze([]),
  repositories: Object.freeze([]),
  repositoryLimit: REPOSITORY_LIMIT_DEFAULT,
  backends: Object.freeze([]),
})

/** One config read: validated rules, optimistic-concurrency revision, and any load error. */
export interface LoadedRepositoriesConfig {
  rules: RepositoriesRules
  revision: string
  version?: WorkspaceFsVersion
  error?: string
}

/** Optional subpath override when a host stores the file elsewhere inside the workspace. */
export interface RepositoriesConfigOptions {
  readonly configDir?: string
  readonly configFile?: string
}

function isRelativePaths(items: readonly unknown[]): items is readonly string[] {
  return items.every(item => validateRelPath(item) !== undefined)
}

function readBackends(value: unknown): BackendPreference[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > REPOSITORY_CONFIG_PATH_MAX) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'Backend preferences must be a list of path and backend pairs.')
  }
  const entries: readonly unknown[] = value
  const seen = new Set<string>()
  return entries.map(entry => {
    if (!isRecord(entry) || Object.keys(entry).some(key => key !== 'path' && key !== 'vcs')) {
      throw new RepositoryConfigError(CONFIG_INVALID, 'Each backend preference names a path and a backend.')
    }
    const path = validateRepoPath(entry.path)
    const vcs = entry.vcs
    if (path === undefined || typeof vcs !== 'string' || !BACKENDS.has(vcs as VcsBackendId) || seen.has(path)) {
      throw new RepositoryConfigError(CONFIG_INVALID, 'Each backend preference names one relative path and a known backend.')
    }
    seen.add(path)
    return { path, vcs: vcs as VcsBackendId }
  })
}

function readPathList(value: Record<string, unknown>, key: 'scanDirectories' | 'repositories'): readonly string[] {
  const raw = value[key]
  if (raw !== undefined && !Array.isArray(raw)) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'Repository configuration paths must be relative to this workspace directory.')
  }
  const items: readonly unknown[] = raw === undefined ? [] : raw
  if (items.length > REPOSITORY_CONFIG_PATH_MAX || !isRelativePaths(items)) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'Repository configuration paths must be relative to this workspace directory.')
  }
  return [...new Set(items)]
}

function readRepositoryLimit(value: unknown): RepositoryLimit {
  if (value === undefined) return REPOSITORY_LIMIT_DEFAULT
  const limit = parseRepositoryLimit(value)
  if (limit === undefined) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'The repository limit must be a whole number from 1 to 1000, or "unlimited".')
  }
  return limit
}

/** Parse and validate the discovery rules object of `.dsh/repositories.json`. */
export function readRepositoriesRules(value: unknown): RepositoriesRules {
  if (!isRecord(value) || Object.keys(value).some(key => !Object.hasOwn(DEFAULT_REPOSITORIES_RULES, key))) {
    throw new RepositoryConfigError(
      CONFIG_INVALID,
      'The repository configuration may only contain scanDirectories, repositories, repositoryLimit, and backends.',
    )
  }
  return {
    scanDirectories: readPathList(value, 'scanDirectories'),
    repositories: readPathList(value, 'repositories'),
    repositoryLimit: readRepositoryLimit(value.repositoryLimit),
    backends: readBackends(value.backends),
  }
}

/** Resolve `<cwd>/.dsh/repositories.json`, refusing symlinked directories, symlinked files, or escapes. */
async function configTarget(
  fs: WorkspaceFileSystem,
  cwd: WorkspaceFsTarget,
  signal?: AbortSignal,
  options?: RepositoriesConfigOptions,
): Promise<WorkspaceFsTarget> {
  const dirName = options?.configDir ?? REPOSITORIES_CONFIG_DIR
  const fileName = options?.configFile ?? REPOSITORIES_CONFIG_FILE
  const directory = join(fs.processPath(cwd), dirName)
  const path = join(directory, fileName)
  const info = await fs.lstat(directory, {}, signal)
  const file = info?.type === 'directory' ? await fs.lstat(path, {}, signal) : undefined
  if ((info !== undefined && info.type !== 'directory') || file?.type === 'symlink') {
    throw new RepositoryConfigError('repository-path-unavailable', 'The repository configuration path is unavailable.')
  }
  const target = await fs.resolve(path, { signal })
  if (!fs.contains(cwd, target) || !sameRepoPath(path, fs.processPath(target))) {
    throw new RepositoryConfigError('repository-path-unavailable', 'The repository configuration path is unavailable.')
  }
  return target
}

/** Load `<cwd>/.dsh/repositories.json` with freshness verification. */
export async function loadRepositoriesConfig(
  fs: WorkspaceFileSystem,
  cwd: WorkspaceFsTarget,
  signal?: AbortSignal,
  options?: RepositoriesConfigOptions,
): Promise<LoadedRepositoriesConfig> {
  let bytes: Uint8Array
  let info: WorkspaceFsInfo | undefined
  try {
    const target = await configTarget(fs, cwd, signal, options)
    info = await fs.stat(target, signal)
    if (info === undefined) return { rules: DEFAULT_REPOSITORIES_RULES, revision: 'absent' }
    if (info.type !== 'file') return { rules: DEFAULT_REPOSITORIES_RULES, revision: 'invalid', error: CONFIG_INVALID }
    bytes = await fs.readBytes(target, signal, MAX_BYTES)
    if ((await fs.stat(target, signal))?.version !== info.version) {
      return { rules: DEFAULT_REPOSITORIES_RULES, revision: 'invalid', error: 'repository-config-conflict' }
    }
    const revision = createHash('sha256').update(info.version).update('\0').update(bytes).digest('hex')
    const rules = readRepositoriesRules(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    return { rules, revision, version: info.version }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    const code = errorCode(error)
    return {
      rules: DEFAULT_REPOSITORIES_RULES,
      revision: 'invalid',
      error: code === 'repository-path-unavailable' ? code : CONFIG_INVALID,
    }
  }
}

/** Write `<cwd>/.dsh/repositories.json` guarded by the revision observed during load. */
export async function writeRepositoriesConfig(
  fs: WorkspaceFileSystem,
  cwd: WorkspaceFsTarget,
  current: LoadedRepositoriesConfig,
  rules: RepositoriesRules,
  scopeId: string | null,
  signal?: AbortSignal,
  options?: RepositoriesConfigOptions,
): Promise<void> {
  const text = `${JSON.stringify({
    scanDirectories: rules.scanDirectories,
    repositories: rules.repositories,
    ...(rules.repositoryLimit === REPOSITORY_LIMIT_DEFAULT ? {} : { repositoryLimit: rules.repositoryLimit }),
    ...(rules.backends.length === 0 ? {} : { backends: rules.backends }),
  }, null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_BYTES) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'The repository configuration exceeds the size limit.')
  }
  const target = await configTarget(fs, cwd, signal, options)
  const expected: WorkspaceFsWriteIntent = current.version === undefined
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: current.version }
  try {
    await fs.writeText(target, text, expected, signal, {
      mode: 'workspace-write',
      workspaceRoot: fs.processPath(cwd),
      scope: scopeId === null ? undefined : scopeId,
    })
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    const code = errorCode(error)
    if (code !== undefined && ['FS_STALE_VERSION', 'FS_NOT_OBSERVED', 'FS_ALREADY_EXISTS'].includes(code)) {
      throw new RepositoryConfigError('repository-config-conflict', 'The repository configuration changed. Reload it before saving.')
    }
    throw new RepositoryConfigError('repository-config-write-failed', 'The repository configuration could not be saved.')
  }
}
