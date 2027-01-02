/**
 * Reading and atomic version-guarded writing of workspace JSON configs under a
 * hidden directory (defaulting to `<workspace>/.kanon/` for the shared
 * `<workspace>/.kanon/repositories.json`).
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
import type { RepositoriesRules } from '../core/protocol.js'
import type { WorkspaceFileSystem, WorkspaceFsTarget, WorkspaceFsVersion, WorkspaceFsWriteIntent } from './fs.js'
import { sameRepoPath } from './fs.js'

const MAX_BYTES = 64 * 1024
const CONFIG_INVALID = 'repository-config-invalid'
const CONFLICT_CODES = new Set(['FS_STALE_VERSION', 'FS_NOT_OBSERVED', 'FS_ALREADY_EXISTS'])

export const REPOSITORIES_CONFIG_DIR = '.kanon'
export const REPOSITORIES_CONFIG_FILE = 'repositories.json'

export const DEFAULT_REPOSITORIES_RULES: RepositoriesRules = Object.freeze({
  scanDirectories: Object.freeze([]),
  repositories: Object.freeze([]),
  repositoryLimit: REPOSITORY_LIMIT_DEFAULT,
})

/** One read of a version-guarded JSON file under `<workspace>/<configDir>/`. */
export interface LoadedWorkspaceJson<T> {
  value: T
  revision: string
  version?: WorkspaceFsVersion
  error?: string
}

/** One `.kanon/repositories.json` read: validated rules, optimistic revision, and any load error. */
export interface LoadedRepositoriesConfig {
  rules: RepositoriesRules
  /** Former Git selections, for migration only. Presence includes an empty legacy list. */
  legacyGitPaths?: readonly string[]
  revision: string
  version?: WorkspaceFsVersion
  error?: string
}

function assertConfigDirName(configDir: string): void {
  if (configDir === '' || configDir === '.' || configDir === '..' || /[/\\\0]/u.test(configDir)) {
    throw new RepositoryConfigError('repository-path-unavailable', 'The repository configuration path is unavailable.')
  }
}

/** Resolve `<cwd>/<configDir>/<fileName>`, refusing symlinked directories, symlinked files, or escapes. */
async function workspaceConfigTarget(
  fs: WorkspaceFileSystem,
  cwd: WorkspaceFsTarget,
  fileName: string,
  signal?: AbortSignal,
  configDir: string = REPOSITORIES_CONFIG_DIR,
): Promise<WorkspaceFsTarget> {
  assertConfigDirName(configDir)
  const directory = join(fs.processPath(cwd), configDir)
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

/** Read and validate `<cwd>/<configDir>/<fileName>` with TOCTOU version checks and a content hash revision. */
export async function loadWorkspaceJson<T>(
  fs: WorkspaceFileSystem,
  cwd: WorkspaceFsTarget,
  fileName: string,
  defaults: T,
  parse: (raw: unknown) => T,
  signal?: AbortSignal,
  configDir: string = REPOSITORIES_CONFIG_DIR,
): Promise<LoadedWorkspaceJson<T>> {
  try {
    const target = await workspaceConfigTarget(fs, cwd, fileName, signal, configDir)
    const info = await fs.stat(target, signal)
    if (info === undefined) return { value: defaults, revision: 'absent' }
    if (info.type !== 'file') return { value: defaults, revision: 'invalid', error: CONFIG_INVALID }
    const bytes = await fs.readBytes(target, signal, MAX_BYTES)
    if ((await fs.stat(target, signal))?.version !== info.version) {
      return { value: defaults, revision: 'invalid', error: 'repository-config-conflict' }
    }
    const revision = createHash('sha256').update(info.version).update('\0').update(bytes).digest('hex')
    const value = parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    return { value, revision, version: info.version }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    const code = errorCode(error)
    return {
      value: defaults,
      revision: 'invalid',
      error: code === 'repository-path-unavailable' ? code : CONFIG_INVALID,
    }
  }
}

/** Write `<cwd>/<configDir>/<fileName>` atomically under the version token read during load. */
export async function writeWorkspaceJson(
  fs: WorkspaceFileSystem,
  cwd: WorkspaceFsTarget,
  fileName: string,
  expectedVersion: WorkspaceFsVersion | undefined,
  payload: unknown,
  scopeId: string | null,
  signal?: AbortSignal,
  configDir: string = REPOSITORIES_CONFIG_DIR,
): Promise<void> {
  const text = `${JSON.stringify(payload, null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_BYTES) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'The configuration exceeds the size limit.')
  }
  const target = await workspaceConfigTarget(fs, cwd, fileName, signal, configDir)
  const expected: WorkspaceFsWriteIntent = expectedVersion === undefined
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: expectedVersion }
  try {
    await fs.writeText(target, text, expected, signal, {
      mode: 'workspace-write',
      workspaceRoot: fs.processPath(cwd),
      scope: scopeId ?? undefined,
    })
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    const code = errorCode(error)
    if (code !== undefined && CONFLICT_CODES.has(code)) {
      throw new RepositoryConfigError('repository-config-conflict', 'The repository configuration changed. Reload it before saving.')
    }
    throw new RepositoryConfigError('repository-config-write-failed', 'The repository configuration could not be saved.')
  }
}

function readLegacyGitPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > REPOSITORY_CONFIG_PATH_MAX) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'Backend preferences must be a list of path and backend pairs.')
  }
  const seen = new Set<string>()
  const gitPaths: string[] = []
  for (const entry of value as readonly unknown[]) {
    if (!isRecord(entry) || Object.keys(entry).some(key => key !== 'path' && key !== 'vcs')) {
      throw new RepositoryConfigError(CONFIG_INVALID, 'Each backend preference names a path and a backend.')
    }
    const path = validateRepoPath(entry.path)
    const vcs = entry.vcs
    if (path === undefined || (vcs !== 'git' && vcs !== 'jujutsu') || seen.has(path)) {
      throw new RepositoryConfigError(CONFIG_INVALID, 'Each backend preference names one relative path and a known backend.')
    }
    seen.add(path)
    if (vcs === 'git') gitPaths.push(path)
  }
  return gitPaths
}

function readPathList(value: Record<string, unknown>, key: 'scanDirectories' | 'repositories'): readonly string[] {
  const raw = value[key]
  if (raw !== undefined && !Array.isArray(raw)) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'Repository configuration paths must be relative to this workspace directory.')
  }
  const items: readonly unknown[] = raw ?? []
  if (items.length > REPOSITORY_CONFIG_PATH_MAX || !items.every(item => validateRelPath(item) !== undefined)) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'Repository configuration paths must be relative to this workspace directory.')
  }
  return [...new Set(items as readonly string[])]
}

function readRepositoryLimit(value: unknown): RepositoryLimit {
  if (value === undefined) return REPOSITORY_LIMIT_DEFAULT
  const limit = parseRepositoryLimit(value)
  if (limit === undefined) {
    throw new RepositoryConfigError(CONFIG_INVALID, 'The repository limit must be a whole number from 1 to 1000, or "unlimited".')
  }
  return limit
}

/** Parse and validate the discovery rules object of `.kanon/repositories.json`. */
export function readRepositoriesRules(value: unknown): RepositoriesRules {
  if (!isRecord(value) || Object.keys(value).some(key => !Object.hasOwn(DEFAULT_REPOSITORIES_RULES, key))) {
    throw new RepositoryConfigError(
      CONFIG_INVALID,
      'The repository configuration may only contain scanDirectories, repositories and repositoryLimit.',
    )
  }
  return {
    scanDirectories: readPathList(value, 'scanDirectories'),
    repositories: readPathList(value, 'repositories'),
    repositoryLimit: readRepositoryLimit(value.repositoryLimit),
  }
}

type ConfigData = Pick<LoadedRepositoriesConfig, 'rules' | 'legacyGitPaths'>

function readConfig(value: unknown): ConfigData {
  if (!isRecord(value) || !Object.hasOwn(value, 'backends')) return { rules: readRepositoriesRules(value) }
  const { backends, ...rules } = value
  return { rules: readRepositoriesRules(rules), legacyGitPaths: readLegacyGitPaths(backends) }
}

/** Load `<cwd>/.kanon/repositories.json` with freshness verification. */
export async function loadRepositoriesConfig(
  fs: WorkspaceFileSystem,
  cwd: WorkspaceFsTarget,
  signal?: AbortSignal,
): Promise<LoadedRepositoriesConfig> {
  const loaded = await loadWorkspaceJson(fs, cwd, REPOSITORIES_CONFIG_FILE, { rules: DEFAULT_REPOSITORIES_RULES }, readConfig, signal)
  return {
    ...loaded.value,
    revision: loaded.revision,
    ...(loaded.version !== undefined ? { version: loaded.version } : {}),
    ...(loaded.error !== undefined ? { error: loaded.error } : {}),
  }
}

/** Write `<cwd>/.kanon/repositories.json` guarded by the revision observed during load. */
export async function writeRepositoriesConfig(
  fs: WorkspaceFileSystem,
  cwd: WorkspaceFsTarget,
  current: LoadedRepositoriesConfig,
  rules: RepositoriesRules,
  scopeId: string | null,
  signal?: AbortSignal,
): Promise<void> {
  await writeWorkspaceJson(fs, cwd, REPOSITORIES_CONFIG_FILE, current.version, {
    scanDirectories: rules.scanDirectories,
    repositories: rules.repositories,
    ...(rules.repositoryLimit === REPOSITORY_LIMIT_DEFAULT ? {} : { repositoryLimit: rules.repositoryLimit }),
  }, scopeId, signal)
}
