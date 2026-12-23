/**
 * Workspace repository discovery, direct target eligibility checks, rule
 * preview, and configuration editing built on `<workspace>/.dsh/repositories.json`.
 */

import { dirname, isAbsolute, join, relative, sep } from 'node:path'

import { isAbortError, RepositoryConfigError } from '../core/errors.js'
import {
  AUTO_DIR_CHILDREN_MAX,
  DIRECTORY_CHECK_MAX,
  NESTED_DIR_CHILDREN_MAX,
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
import type { LoadedRepositoriesConfig } from './config.js'
import { loadRepositoriesConfig, readRepositoriesRules, writeRepositoriesConfig } from './config.js'
import type { WorkspaceFileSystem, WorkspaceFsDirEntry, WorkspaceFsTarget } from './fs.js'
import { isPathWithin, requireCwdTarget, sameRepoPath } from './fs.js'
import { probeUnlistedHint, REPOSITORY_SCAN_IGNORED } from './unlisted.js'
import { inspectVcsCheckout, markersAt } from './vcs-metadata.js'

const ENCLOSING_MAX_DEPTH = 64
const INSPECT_CONCURRENCY = 16
const CONFIG_PATH_KEYS = ['scanDirectories', 'repositories'] as const

export interface EnclosingRepository {
  path: string
  vcs: string | undefined
  availableVcs: string[]
}

export type ResolvedRepository = EnclosingRepository

export interface SaveRepositoriesBody {
  revision: unknown
  scanDirectories: unknown
  repositories: unknown
  repositoryLimit: unknown
  backends: unknown
}

export interface DiscoverRepositoriesOptions {
  /** Annotate each discovered repository with pure-FS worktree/commonDir metadata (default `true`). */
  readonly inspectCheckouts?: boolean
  /** Run the ultra-light depth-2 unlisted container probe using the same top-level listing (default `false`). */
  readonly includeUnlistedHint?: boolean
  /** Pre-listed direct children of `cwd` so callers can avoid a second `listDir(cwd)` call. */
  readonly topEntries?: readonly WorkspaceFsDirEntry[]
}

/** Run an async mapper over `items` with bounded concurrency. */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx])
    }
  }))
  return results
}

function backendPreferences(backends: readonly BackendPreference[], canonicalCwd: string): (path: string) => string | undefined {
  const choices = new Map(backends.map(entry => [entry.path, entry.vcs]))
  return path => {
    const name = relative(canonicalCwd, path)
    return choices.get(name === '' ? '.' : name.split(sep).join('/'))
  }
}

function effectiveBackend(available: readonly string[], preferred: string | undefined): string | undefined {
  if (available.length === 0) return undefined
  return preferred !== undefined && available.includes(preferred) ? preferred : available[0]
}

async function resolveTarget(fs: WorkspaceFileSystem, path: string, signal?: AbortSignal): Promise<WorkspaceFsTarget | undefined> {
  try {
    return await fs.resolve(path, { signal })
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    return undefined
  }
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
  return !sameRepoPath(parent, path) && sameRepoPath(parent, dirname(path)) && !REPOSITORY_SCAN_IGNORED.has(repositoryName(path))
}

async function listChildDirectories(
  fs: WorkspaceFileSystem,
  parent: WorkspaceFsTarget,
  boundary: WorkspaceFsTarget,
  signal?: AbortSignal,
  preloaded?: readonly WorkspaceFsDirEntry[],
  maxChildren?: number,
): Promise<{ readonly children: Array<{ readonly path: string; readonly target: WorkspaceFsTarget }>; readonly exceeded: boolean }> {
  let entries = preloaded
  if (entries === undefined) {
    try {
      entries = await fs.listDir(parent, signal)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      return { children: [], exceeded: false }
    }
  }
  const parentPath = fs.processPath(parent)
  const children: Array<{ readonly path: string; readonly target: WorkspaceFsTarget }> = []
  for (const entry of entries) {
    if (entry.type !== 'directory' || REPOSITORY_SCAN_IGNORED.has(entry.name)) continue
    const path = fs.processPath(entry.target)
    if (!fs.contains(boundary, entry.target) || !fs.contains(parent, entry.target) || !directChild(parentPath, path)) {
      continue
    }
    if (maxChildren !== undefined && children.length >= maxChildren) {
      return { children: [], exceeded: true }
    }
    children.push({ path, target: entry.target })
  }
  return { children, exceeded: false }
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
      const target = await resolveTarget(fs, directory, signal)
      if (target === undefined) return undefined
      const path = fs.processPath(target)
      return { path, vcs: effectiveBackend(available, prefer(path)), availableVcs: available }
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
): Promise<EnclosingRepository | null> {
  const cwdTarget = await resolveTarget(fs, cwd, signal)
  if (cwdTarget === undefined) return null
  const canonicalCwd = fs.processPath(cwdTarget)
  const { rules } = await loadRepositoriesConfig(fs, cwdTarget, signal)
  return (await enclosingRepository(fs, canonicalCwd, signal, backendPreferences(rules.backends, canonicalCwd))) ?? null
}

function createCollector(
  fs: WorkspaceFileSystem,
  cwdTarget: WorkspaceFsTarget,
  signal: AbortSignal | undefined,
  prefer: (path: string) => string | undefined,
  limit: RepositoryLimit,
) {
  const entries = new Map<string, DiscoveredWorkspaceRepository>()
  const targets = new Map<string, WorkspaceFsTarget>()
  let topChecked = 0
  let nestedChecked = 0
  let truncation: DiscoveryTruncation | null = null

  function add(path: string, target: WorkspaceFsTarget | undefined, available: string[], source: RepositorySource, enclosing = false): void {
    const previous = entries.get(path)
    if (previous !== undefined) {
      if (!previous.sources.some(item => item.kind === source.kind && item.path === source.path)) previous.sources.push(source)
      if (target !== undefined && !targets.has(path)) targets.set(path, target)
      return
    }
    if (limit !== 'unlimited' && entries.size >= limit) {
      truncation ??= 'repository-limit'
      return
    }
    entries.set(path, {
      path,
      name: repositoryName(path),
      enclosing,
      vcs: effectiveBackend(available, prefer(path)),
      availableVcs: available,
      sources: [source],
    })
    if (target !== undefined) targets.set(path, target)
  }

  async function inspectTopLevel(path: string, target: WorkspaceFsTarget | undefined, source: RepositorySource): Promise<boolean> {
    if (topChecked === DIRECTORY_CHECK_MAX) {
      truncation ??= 'directory-limit'
      return false
    }
    topChecked += 1
    const available = await markersAt(fs, path, signal)
    if (available.length > 0) add(path, target, available, source)
    return true
  }

  async function scanTopLevel(
    target: WorkspaceFsTarget,
    source: RepositorySource,
    preloaded?: readonly WorkspaceFsDirEntry[],
    maxChildren?: number,
  ): Promise<void> {
    const { children, exceeded } = await listChildDirectories(fs, target, cwdTarget, signal, preloaded, maxChildren)
    if (exceeded) {
      truncation ??= 'directory-limit'
      return
    }
    for (const child of children) {
      if (!await inspectTopLevel(child.path, child.target, source)) break
    }
  }

  /** BFS recursive depth-1 expansion inside every discovered repository strictly within `canonicalCwd`. */
  async function expandNestedDepthOne(canonicalCwd: string): Promise<void> {
    const visited = new Set<string>([canonicalCwd])
    const queue: Array<{ path: string; target: WorkspaceFsTarget; source: RepositorySource; depth: number }> = []

    for (const repo of entries.values()) {
      if (!isPathWithin(canonicalCwd, repo.path) || visited.has(repo.path)) continue
      const target = targets.get(repo.path) ?? await resolveTarget(fs, repo.path, signal)
      if (target === undefined) continue
      visited.add(repo.path)
      queue.push({ path: repo.path, target, source: repo.sources[0] ?? { kind: 'default' }, depth: 0 })
    }

    for (let head = 0; head < queue.length; head += 1) {
      const current = queue[head]
      if (current.depth >= NESTED_MAX_DEPTH) continue
      const { children, exceeded } = await listChildDirectories(fs, current.target, cwdTarget, signal, undefined, NESTED_DIR_CHILDREN_MAX)
      if (exceeded) {
        truncation ??= 'directory-limit'
        continue
      }
      for (const child of children) {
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
          queue.push({ path: child.path, target: child.target, source: current.source, depth: current.depth + 1 })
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
  const { rules, revision, error } = await loadRepositoriesConfig(fs, cwdTarget, signal)
  const prefer = backendPreferences(rules.backends, canonicalCwd)
  const collector = createCollector(fs, cwdTarget, signal, prefer, rules.repositoryLimit)

  const enclosing = await enclosingRepository(fs, canonicalCwd, signal, prefer)
  if (enclosing !== undefined) {
    collector.add(enclosing.path, sameRepoPath(enclosing.path, canonicalCwd) ? cwdTarget : undefined, enclosing.availableVcs, { kind: 'default' }, true)
  }

  for (const relPath of rules.repositories) {
    const target = await resolveDirectory(fs, cwdTarget, relPath, signal)
    if (target !== undefined) await collector.inspectTopLevel(fs.processPath(target), target, { kind: 'repository', path: relPath })
  }

  let cwdEntries = options?.topEntries
  if (cwdEntries === undefined) {
    try {
      cwdEntries = await fs.listDir(cwdTarget, signal)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      cwdEntries = []
    }
  }
  await collector.scanTopLevel(cwdTarget, { kind: 'default' }, cwdEntries, AUTO_DIR_CHILDREN_MAX)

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

  const unlistedHint = options?.includeUnlistedHint === true
    ? (await probeUnlistedHint(fs, canonicalCwd, signal, {
        rules,
        topEntries: cwdEntries,
        listedRoots: repositories.map(repo => repo.path),
        listedCommons: repositories.flatMap(repo => (repo.commonDir ? [repo.commonDir] : [])),
      }).catch(err => {
        if (signal?.aborted || isAbortError(err)) throw err
        return { directories: [] }
      })).directories
    : []

  return {
    repositories,
    truncation,
    unlistedHint,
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

/** Direct O(depth) eligibility check for one repository root mirroring recursive depth-1 discovery. */
export async function resolveWorkspaceRepository(
  fs: WorkspaceFileSystem,
  cwd: string,
  query: string,
  signal?: AbortSignal,
): Promise<ResolvedRepository | undefined> {
  if (!isAbsolute(query)) return undefined
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const canonicalCwd = fs.processPath(cwdTarget)
  const { rules } = await loadRepositoriesConfig(fs, cwdTarget, signal)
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

  let current = path
  let eligible = false
  for (let step = 0; step <= NESTED_MAX_DEPTH; step += 1) {
    if (directChild(canonicalCwd, current) || await matchesConfiguredPath(fs, cwdTarget, current, rules, signal)) {
      eligible = true
      break
    }
    const parent = dirname(current)
    if (!isPathWithin(canonicalCwd, parent) || sameRepoPath(parent, current) || !directChild(parent, current)) break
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
    const target = relPath === '.' ? cwdTarget : await resolveDirectory(fs, cwdTarget, relPath, signal)
    return target === undefined ? undefined : markersAt(fs, fs.processPath(target), signal)
  }
  const describe = async (paths: readonly string[], checkMarker: boolean): Promise<ConfigPathEntry[]> => {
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
    backends.push({ path: entry.path, vcs: entry.vcs, available: (await markersFor(entry.path))?.includes(entry.vcs) === true })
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
): Promise<RepositoriesConfigDescription> {
  const target = await requireCwdTarget(fs, cwd, signal)
  return describeConfig(fs, target, await loadRepositoriesConfig(fs, target, signal), signal)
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
): Promise<RepositoryPreviewAnswer> {
  const rel = validateRelPath(rawPath)
  if (rel === undefined || (kind !== 'directory' && kind !== 'repository')) throw unavailablePath()
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const target = await resolveDirectory(fs, cwdTarget, rel, signal)
  if (target === undefined) throw unavailablePath()
  const base = fs.processPath(cwdTarget)
  const { rules } = await loadRepositoriesConfig(fs, cwdTarget, signal)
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
): Promise<RepositoriesConfigDescription> {
  if (typeof revision !== 'string' || !Array.isArray(scanDirectories) || !Array.isArray(repositories)) {
    throw new RepositoryConfigError('repository-config-invalid', 'The repository configuration requires a revision and both path lists.')
  }
  const rules = readRepositoriesRules({ scanDirectories, repositories, repositoryLimit, backends })
  const target = await requireCwdTarget(fs, cwd, signal)
  const current = await loadRepositoriesConfig(fs, target, signal)
  if (current.error === 'repository-path-unavailable') throw unavailablePath()
  if (revision !== current.revision || current.error === 'repository-config-conflict') {
    throw new RepositoryConfigError('repository-config-conflict', 'The repository configuration changed. Reload it before saving.')
  }
  if (current.error !== undefined) {
    throw new RepositoryConfigError('repository-config-invalid', 'Correct the repository configuration file before saving.')
  }

  const draft = await describeConfig(fs, target, { rules, revision }, signal)
  for (const key of CONFIG_PATH_KEYS) {
    if (draft[key].some(entry => !entry.available && !current.rules[key].includes(entry.path))) throw unavailablePath()
  }
  const previous = new Map(current.rules.backends.map(entry => [entry.path, entry.vcs]))
  if (draft.backends.some(entry => !entry.available && previous.get(entry.path) !== entry.vcs)) throw unavailablePath()

  await writeRepositoriesConfig(fs, target, current, rules, scopeId, signal)
  return describeConfig(fs, target, await loadRepositoriesConfig(fs, target, signal), signal)
}
