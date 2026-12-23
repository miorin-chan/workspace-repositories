/**
 * Workspace repository discovery, direct target eligibility checks, rule
 * preview, and configuration editing built on `<workspace>/.dsh/repositories.json`.
 *
 * Discovery follows three ordered tiers:
 * 1. Nearest enclosing repository (walking up from `cwd`).
 * 2. Top-level workspace rules: explicit `repositories`, direct depth-1 children
 *    of `cwd`, and `scanDirectories` (self + direct depth-1 children), bounded by
 *    `DIRECTORY_CHECK_MAX`.
 * 3. Recursive depth-1 expansion inside every discovered repository strictly
 *    within `cwd`: if a discovered repository itself contains a direct depth-1
 *    child repository, discovery continues recursively into that child repository
 *    (stopping immediately at non-repository directories).
 */

import { dirname, isAbsolute, join, relative, sep } from 'node:path'

import { isAbortError, RepositoryConfigError } from '../core/errors.js'
import {
  DIRECTORY_CHECK_MAX,
  NESTED_DIRECTORY_CHECK_MAX,
  NESTED_MAX_DEPTH,
  REPOSITORY_LIMIT_DEFAULT,
} from '../core/limits.js'
import type { DiscoveryTruncation, RepositoryLimit } from '../core/limits.js'
import { repositoryName, validateRelPath } from '../core/paths.js'
import type {
  BackendPreference,
  ConfigBackendEntry,
  ConfigPathEntry,
  DiscoveredWorkspaceRepository,
  RepositoriesConfigDescription,
  RepositoriesRules,
  RepositoryPreviewAnswer,
  RepositorySource,
  WorkspaceRepositoryListing,
} from '../core/protocol.js'
import type { LoadedRepositoriesConfig, RepositoriesConfigOptions } from './config.js'
import { loadRepositoriesConfig, readRepositoriesRules, writeRepositoriesConfig } from './config.js'
import type { WorkspaceFileSystem, WorkspaceFsTarget } from './fs.js'
import { isPathWithin, sameRepoPath } from './fs.js'
import { inspectVcsCheckout, markersAt } from './vcs-metadata.js'

/** Directories never worth inspecting as repository roots during discovery. */
export const REPOSITORY_SCAN_IGNORED = new Set([
  '.git',
  '.jj',
  'node_modules',
  '.pnpm-store',
  '.next',
  '.turbo',
  '.venv',
  '__pycache__',
  '.cache',
  'target',
])

/** How far the upward marker walk may go before giving up. */
const ENCLOSING_MAX_DEPTH = 64

/** Maximum concurrent checkout metadata inspections after discovery. */
const INSPECT_CONCURRENCY = 16

const CONFIG_PATH_KEYS = ['scanDirectories', 'repositories'] as const

/** The nearest repository enclosing a working directory. */
export interface EnclosingRepository {
  path: string
  vcs: string | undefined
  availableVcs: string[]
}

/** One resolved eligible repository accepted for a direct target check. */
export interface ResolvedRepository {
  path: string
  vcs: string | undefined
  availableVcs: string[]
}

/** Raw save body validated before persisting `.dsh/repositories.json`. */
export interface SaveRepositoriesBody {
  revision: unknown
  scanDirectories: unknown
  repositories: unknown
  repositoryLimit: unknown
  backends: unknown
}

/** Options controlling workspace repository discovery. */
export interface DiscoverRepositoriesOptions extends RepositoriesConfigOptions {
  /** Whether to annotate each discovered repository with pure-FS worktree/commonDir metadata (default `true`). */
  readonly inspectCheckouts?: boolean
}

function backendKey(canonicalCwd: string, path: string): string {
  const name = relative(canonicalCwd, path)
  return name === '' ? '.' : name.split(sep).join('/')
}

function backendPreferences(
  backends: readonly BackendPreference[],
  canonicalCwd: string,
): (path: string) => string | undefined {
  const choices = new Map(backends.map(entry => [entry.path, entry.vcs]))
  return path => choices.get(backendKey(canonicalCwd, path))
}

function effectiveBackend(available: readonly string[], preferred: string | undefined): string | undefined {
  if (available.length === 0) return undefined
  return preferred !== undefined && available.includes(preferred) ? preferred : available[0]
}

async function resolveTarget(
  fs: WorkspaceFileSystem,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceFsTarget | undefined> {
  try {
    return await fs.resolve(path, { signal })
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    return undefined
  }
}

async function canonicalPath(
  fs: WorkspaceFileSystem,
  path: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const target = await resolveTarget(fs, path, signal)
  return target === undefined ? undefined : fs.processPath(target)
}

/** Resolve the workspace directory, throwing `no-cwd` when unavailable. */
export async function requireCwdTarget(
  fs: WorkspaceFileSystem,
  cwd: string,
  signal?: AbortSignal,
): Promise<WorkspaceFsTarget> {
  const target = await resolveTarget(fs, cwd, signal)
  if (target === undefined) {
    throw new RepositoryConfigError('no-cwd', 'The workspace working directory is not available.')
  }
  return target
}

async function resolveDirectory(
  fs: WorkspaceFileSystem,
  cwd: WorkspaceFsTarget,
  relPath: string,
  signal?: AbortSignal,
): Promise<WorkspaceFsTarget | undefined> {
  const target = await resolveTarget(fs, join(fs.processPath(cwd), relPath), signal)
  if (target === undefined || !fs.contains(cwd, target)) return undefined
  try {
    return (await fs.stat(target, signal))?.type === 'directory' ? target : undefined
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    return undefined
  }
}

function directChild(parent: string, path: string): boolean {
  return !sameRepoPath(parent, path)
    && sameRepoPath(parent, dirname(path))
    && !REPOSITORY_SCAN_IGNORED.has(repositoryName(path))
}

async function* childDirectories(
  fs: WorkspaceFileSystem,
  parent: WorkspaceFsTarget,
  boundary: WorkspaceFsTarget,
  signal?: AbortSignal,
): AsyncGenerator<{ readonly path: string; readonly target: WorkspaceFsTarget }> {
  let entries
  try {
    entries = await fs.listDir(parent, signal)
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    return
  }
  const parentPath = fs.processPath(parent)
  for (const entry of entries) {
    const path = fs.processPath(entry.target)
    if (
      entry.type === 'directory'
      && !REPOSITORY_SCAN_IGNORED.has(entry.name)
      && fs.contains(boundary, entry.target)
      && fs.contains(parent, entry.target)
      && directChild(parentPath, path)
    ) {
      yield { path, target: entry.target }
    }
  }
}

async function enclosingRepository(
  fs: WorkspaceFileSystem,
  canonicalCwd: string,
  signal?: AbortSignal,
  prefer: (path: string) => string | undefined = () => undefined,
): Promise<EnclosingRepository | undefined> {
  let directory = canonicalCwd
  for (let depth = 0; depth < ENCLOSING_MAX_DEPTH; depth += 1) {
    const available = await markersAt(fs, directory, signal)
    if (available.length > 0) {
      const path = await canonicalPath(fs, directory, signal)
      return path === undefined
        ? undefined
        : { path, vcs: effectiveBackend(available, prefer(path)), availableVcs: available }
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return undefined
}

/** Locate the nearest repository enclosing a working directory without scanning children. */
export async function findEnclosingRepository(
  fs: WorkspaceFileSystem,
  cwd: string,
  signal?: AbortSignal,
  options?: RepositoriesConfigOptions,
): Promise<EnclosingRepository | null> {
  const cwdTarget = await resolveTarget(fs, cwd, signal)
  if (cwdTarget === undefined) return null
  const canonicalCwd = fs.processPath(cwdTarget)
  const { rules } = await loadRepositoriesConfig(fs, cwdTarget, signal, options)
  const prefer = backendPreferences(rules.backends, canonicalCwd)
  return (await enclosingRepository(fs, canonicalCwd, signal, prefer)) ?? null
}

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next
      next += 1
      results[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return results
}

interface RepositoryCollector {
  add(path: string, target: WorkspaceFsTarget | undefined, available: string[], source: RepositorySource, enclosing?: boolean): boolean
  inspectTopLevel(path: string, target: WorkspaceFsTarget | undefined, source: RepositorySource): Promise<boolean>
  scanTopLevel(target: WorkspaceFsTarget, source: RepositorySource): Promise<void>
  expandNestedDepthOne(canonicalCwd: string): Promise<void>
  result(): { repositories: DiscoveredWorkspaceRepository[]; truncation: DiscoveryTruncation | null }
}

function createCollector(
  fs: WorkspaceFileSystem,
  cwdTarget: WorkspaceFsTarget,
  signal: AbortSignal | undefined,
  prefer: (path: string) => string | undefined,
  limit: RepositoryLimit,
): RepositoryCollector {
  const entries = new Map<string, DiscoveredWorkspaceRepository>()
  const targets = new Map<string, WorkspaceFsTarget>()
  let topChecked = 0
  let nestedChecked = 0
  let truncation: DiscoveryTruncation | null = null

  function add(
    path: string,
    target: WorkspaceFsTarget | undefined,
    available: string[],
    source: RepositorySource,
    enclosing = false,
  ): boolean {
    const previous = entries.get(path)
    if (previous !== undefined) {
      if (!previous.sources.some(item => item.kind === source.kind && item.path === source.path)) {
        previous.sources.push(source)
      }
      if (target !== undefined && !targets.has(path)) targets.set(path, target)
      return false
    }
    if (limit === 'unlimited' || entries.size < limit) {
      entries.set(path, {
        path,
        name: repositoryName(path),
        enclosing,
        vcs: effectiveBackend(available, prefer(path)),
        availableVcs: available,
        sources: [source],
      })
      if (target !== undefined) targets.set(path, target)
      return true
    }
    truncation ??= 'repository-limit'
    return false
  }

  async function inspectTopLevel(
    path: string,
    target: WorkspaceFsTarget | undefined,
    source: RepositorySource,
  ): Promise<boolean> {
    if (topChecked === DIRECTORY_CHECK_MAX) {
      truncation ??= 'directory-limit'
      return false
    }
    topChecked += 1
    const available = await markersAt(fs, path, signal)
    if (available.length > 0) add(path, target, available, source)
    return true
  }

  async function scanTopLevel(target: WorkspaceFsTarget, source: RepositorySource): Promise<void> {
    for await (const child of childDirectories(fs, target, cwdTarget, signal)) {
      if (!await inspectTopLevel(child.path, child.target, source)) break
    }
  }

  /**
   * BFS recursive depth-1 expansion inside every discovered repository strictly
   * inside `canonicalCwd`. Only direct children that are themselves repositories
   * are enqueued for further depth-1 checks.
   */
  async function expandNestedDepthOne(canonicalCwd: string): Promise<void> {
    const visited = new Set<string>([canonicalCwd])
    const queue: Array<{ readonly path: string; readonly target: WorkspaceFsTarget; readonly source: RepositorySource; readonly depth: number }> = []

    for (const repo of entries.values()) {
      if (!isPathWithin(canonicalCwd, repo.path) || visited.has(repo.path)) continue
      const target = targets.get(repo.path) ?? await resolveTarget(fs, repo.path, signal)
      if (target === undefined) continue
      visited.add(repo.path)
      queue.push({ path: repo.path, target, source: repo.sources[0] ?? { kind: 'default' }, depth: 0 })
    }

    let head = 0
    while (head < queue.length) {
      const current = queue[head]
      head += 1
      if (current.depth >= NESTED_MAX_DEPTH) continue

      for await (const child of childDirectories(fs, current.target, cwdTarget, signal)) {
        if (nestedChecked === NESTED_DIRECTORY_CHECK_MAX) {
          truncation ??= 'directory-limit'
          return
        }
        nestedChecked += 1
        const available = await markersAt(fs, child.path, signal)
        if (available.length === 0) continue
        add(child.path, child.target, available, current.source)
        if (!visited.has(child.path)) {
          visited.add(child.path)
          queue.push({
            path: child.path,
            target: child.target,
            source: current.source,
            depth: current.depth + 1,
          })
        }
      }
    }
  }

  return {
    add,
    inspectTopLevel,
    scanTopLevel,
    expandNestedDepthOne,
    result: () => ({ repositories: [...entries.values()], truncation }),
  }
}

/** Discover all repositories governed by `.dsh/repositories.json` and default recursive depth-1 rules. */
export async function discoverWorkspaceRepositories(
  fs: WorkspaceFileSystem,
  cwd: string,
  signal?: AbortSignal,
  options?: DiscoverRepositoriesOptions,
): Promise<WorkspaceRepositoryListing> {
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const canonicalCwd = fs.processPath(cwdTarget)
  const { rules, revision, error } = await loadRepositoriesConfig(fs, cwdTarget, signal, options)
  const prefer = backendPreferences(rules.backends, canonicalCwd)
  const collector = createCollector(fs, cwdTarget, signal, prefer, rules.repositoryLimit)

  const enclosing = await enclosingRepository(fs, canonicalCwd, signal, prefer)
  if (enclosing !== undefined) {
    collector.add(enclosing.path, sameRepoPath(enclosing.path, canonicalCwd) ? cwdTarget : undefined, enclosing.availableVcs, { kind: 'default' }, true)
  }

  // Explicit entries retain their slots before broader scans consume the budget.
  for (const relPath of rules.repositories) {
    const target = await resolveDirectory(fs, cwdTarget, relPath, signal)
    if (target !== undefined) {
      await collector.inspectTopLevel(fs.processPath(target), target, { kind: 'repository', path: relPath })
    }
  }

  await collector.scanTopLevel(cwdTarget, { kind: 'default' })

  for (const relPath of rules.scanDirectories) {
    const target = await resolveDirectory(fs, cwdTarget, relPath, signal)
    if (target === undefined) continue
    const source: RepositorySource = { kind: 'directory', path: relPath }
    if (!await collector.inspectTopLevel(fs.processPath(target), target, source)) break
    await collector.scanTopLevel(target, source)
  }

  await collector.expandNestedDepthOne(canonicalCwd)

  const { repositories, truncation } = collector.result()

  if (options?.inspectCheckouts !== false && repositories.length > 0) {
    await mapLimited(repositories, INSPECT_CONCURRENCY, async repo => {
      const meta = await inspectVcsCheckout(fs, repo.path, repo.availableVcs, signal)
      repo.linkedWorktree = meta.linkedWorktree
      if (meta.commonDir !== null) repo.commonDir = meta.commonDir
    })
  }

  return {
    repositories,
    truncation,
    cwd: canonicalCwd,
    configRevision: revision,
    ...(error !== undefined ? { configError: error } : {}),
  }
}

async function matchesConfiguredPath(
  fs: WorkspaceFileSystem,
  cwdTarget: WorkspaceFsTarget,
  path: string,
  rules: RepositoriesRules,
  signal?: AbortSignal,
): Promise<boolean> {
  for (const [paths, scan] of [[rules.repositories, false], [rules.scanDirectories, true]] as const) {
    for (const configured of paths) {
      const candidate = await resolveDirectory(fs, cwdTarget, configured, signal)
      if (candidate === undefined) continue
      const parent = fs.processPath(candidate)
      if (sameRepoPath(parent, path) || (scan && directChild(parent, path))) return true
    }
  }
  return false
}

/**
 * Direct O(depth) eligibility check for one repository root without enumerating the workspace.
 * Mirrors both top-level rules and recursive depth-1 chaining inside discovered repositories.
 */
export async function resolveWorkspaceRepository(
  fs: WorkspaceFileSystem,
  cwd: string,
  query: string,
  signal?: AbortSignal,
  options?: RepositoriesConfigOptions,
): Promise<ResolvedRepository | undefined> {
  if (!isAbsolute(query)) return undefined
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const canonicalCwd = fs.processPath(cwdTarget)
  const { rules } = await loadRepositoriesConfig(fs, cwdTarget, signal, options)
  const prefer = backendPreferences(rules.backends, canonicalCwd)

  const enclosing = await enclosingRepository(fs, canonicalCwd, signal, prefer)
  if (enclosing !== undefined && sameRepoPath(enclosing.path, query)) return enclosing

  if (!isPathWithin(canonicalCwd, query)) return undefined
  const target = await resolveDirectory(fs, cwdTarget, relative(canonicalCwd, query), signal)
  if (target === undefined) return undefined
  const path = fs.processPath(target)
  if (!sameRepoPath(path, query)) return undefined

  const available = await markersAt(fs, path, signal)
  if (available.length === 0) return undefined

  // Walk upward through consecutive repository ancestors inside `cwd` to match recursive depth-1 discovery.
  let current = path
  let eligible = false
  for (let step = 0; step <= NESTED_MAX_DEPTH; step += 1) {
    if (directChild(canonicalCwd, current) || await matchesConfiguredPath(fs, cwdTarget, current, rules, signal)) {
      eligible = true
      break
    }
    const parent = dirname(current)
    if (!isPathWithin(canonicalCwd, parent) || sameRepoPath(parent, current) || !directChild(parent, current)) {
      break
    }
    if ((await markersAt(fs, parent, signal)).length === 0) break
    current = parent
  }

  if (!eligible) return undefined
  const vcs = effectiveBackend(available, prefer(path))
  return vcs === undefined ? undefined : { path, vcs, availableVcs: available }
}

async function describeConfig(
  fs: WorkspaceFileSystem,
  cwdTarget: WorkspaceFsTarget,
  { rules, revision, error }: LoadedRepositoriesConfig,
  signal?: AbortSignal,
): Promise<RepositoriesConfigDescription> {
  const markersFor = async (relPath: string) => {
    const target = relPath === '.'
      ? cwdTarget
      : await resolveDirectory(fs, cwdTarget, relPath, signal)
    return target === undefined ? undefined : markersAt(fs, fs.processPath(target), signal)
  }
  const describe = async (paths: readonly string[], checkMarker: boolean) => {
    const entries: ConfigPathEntry[] = []
    for (const relPath of paths) {
      const available = checkMarker
        ? ((await markersFor(relPath))?.length ?? 0) > 0
        : await resolveDirectory(fs, cwdTarget, relPath, signal) !== undefined
      entries.push({ path: relPath, available })
    }
    return entries
  }
  const backends: ConfigBackendEntry[] = []
  for (const entry of rules.backends) {
    backends.push({
      path: entry.path,
      vcs: entry.vcs,
      available: (await markersFor(entry.path))?.includes(entry.vcs) === true,
    })
  }
  return {
    scanDirectories: await describe(rules.scanDirectories, false),
    repositories: await describe(rules.repositories, true),
    repositoryLimit: rules.repositoryLimit,
    backends,
    revision,
    ...(error !== undefined ? { error } : {}),
  }
}

/** Read `.dsh/repositories.json` with live availability annotations for the configuration dialog. */
export async function describeRepositoriesConfig(
  fs: WorkspaceFileSystem,
  cwd: string,
  signal?: AbortSignal,
  options?: RepositoriesConfigOptions,
): Promise<RepositoriesConfigDescription> {
  const target = await requireCwdTarget(fs, cwd, signal)
  return describeConfig(fs, target, await loadRepositoriesConfig(fs, target, signal, options), signal)
}

function unavailablePath(): RepositoryConfigError {
  return new RepositoryConfigError(
    'repository-path-unavailable',
    'Choose an available directory or repository within this workspace directory.',
  )
}

/** Preview which repositories one candidate scan directory or repository path would contribute. */
export async function previewRepositoryRule(
  fs: WorkspaceFileSystem,
  cwd: string,
  kind: string | null,
  rawPath: string | null,
  signal?: AbortSignal,
  options?: RepositoriesConfigOptions,
): Promise<RepositoryPreviewAnswer> {
  const rel = validateRelPath(rawPath)
  if (rel === undefined || (kind !== 'directory' && kind !== 'repository')) throw unavailablePath()
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const target = await resolveDirectory(fs, cwdTarget, rel, signal)
  if (target === undefined) throw unavailablePath()
  const base = fs.processPath(cwdTarget)
  const { rules } = await loadRepositoriesConfig(fs, cwdTarget, signal, options)
  const collector = createCollector(fs, cwdTarget, signal, backendPreferences(rules.backends, base), REPOSITORY_LIMIT_DEFAULT)
  const source: RepositorySource = { kind, path: rel }
  await collector.inspectTopLevel(fs.processPath(target), target, source)
  if (kind === 'directory') await collector.scanTopLevel(target, source)
  await collector.expandNestedDepthOne(base)
  const { repositories, truncation } = collector.result()
  if (kind === 'repository' && repositories.length === 0) throw unavailablePath()
  return {
    repositories: repositories.map(({ path: repoPath, name, vcs, availableVcs }) => ({
      path: relative(base, repoPath).split(sep).join('/'),
      name,
      vcs,
      availableVcs,
    })),
    truncated: truncation !== null,
  }
}

/** Validate and atomically save `<cwd>/.dsh/repositories.json`. */
export async function saveRepositoriesConfig(
  fs: WorkspaceFileSystem,
  cwd: string,
  scopeId: string | null,
  { revision, scanDirectories, repositories, repositoryLimit, backends }: SaveRepositoriesBody,
  signal?: AbortSignal,
  options?: RepositoriesConfigOptions,
): Promise<RepositoriesConfigDescription> {
  if (typeof revision !== 'string' || !Array.isArray(scanDirectories) || !Array.isArray(repositories)) {
    throw new RepositoryConfigError(
      'repository-config-invalid',
      'The repository configuration requires a revision and both path lists.',
    )
  }
  const rules = readRepositoriesRules({ scanDirectories, repositories, repositoryLimit, backends })
  const target = await requireCwdTarget(fs, cwd, signal)
  const current = await loadRepositoriesConfig(fs, target, signal, options)
  if (current.error === 'repository-path-unavailable') throw unavailablePath()
  if (revision !== current.revision || current.error === 'repository-config-conflict') {
    throw new RepositoryConfigError(
      'repository-config-conflict',
      'The repository configuration changed. Reload it before saving.',
    )
  }
  if (current.error !== undefined) {
    throw new RepositoryConfigError(
      'repository-config-invalid',
      'Correct the repository configuration file before saving.',
    )
  }

  const draft = await describeConfig(fs, target, { rules, revision }, signal)
  for (const key of CONFIG_PATH_KEYS) {
    if (draft[key].some(entry => !entry.available && !current.rules[key].includes(entry.path))) {
      throw unavailablePath()
    }
  }
  const previous = new Map(current.rules.backends.map(entry => [entry.path, entry.vcs]))
  if (draft.backends.some(entry => !entry.available && previous.get(entry.path) !== entry.vcs)) {
    throw unavailablePath()
  }

  await writeRepositoriesConfig(fs, target, current, rules, scopeId, signal, options)
  return describeConfig(fs, target, await loadRepositoriesConfig(fs, target, signal, options), signal)
}
