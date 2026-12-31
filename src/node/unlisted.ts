/**
 * Pure-filesystem unlisted repository discovery:
 * - {@link probeUnlistedHint}: ultra-light depth-2 short-circuit hint probe.
 * - {@link scanUnlistedRepositories}: bounded manual BFS deep scan grouped by container directory.
 */

import { relative, sep } from 'node:path'

import { isAbortError } from '../core/errors.js'
import {
  AUTO_DIR_CHILDREN_MAX,
  UNLISTED_HINT_CHECK_MAX,
  UNLISTED_HINT_CONTAINER_MAX,
  UNLISTED_SCAN_DEPTH,
  UNLISTED_SCAN_DIRECTORY_MAX,
  UNLISTED_SCAN_REPOSITORY_MAX,
} from '../core/limits.js'
import { validateRelPath } from '../core/paths.js'
import { groupUnlistedRoots, VCS_MARKERS } from '../core/protocol.js'
import type { RepositoriesRules, UnlistedHint, UnlistedRoot, UnlistedScanResult } from '../core/protocol.js'
import { loadRepositoriesConfig } from './config.js'
import type { WorkspaceFileSystem, WorkspaceFsDirEntry, WorkspaceFsTarget } from './fs.js'
import { requireCwdTarget, sameRepoPath } from './fs.js'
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

/** Build, dependency, and cache directories skipped by hint probes and manual deep scans. */
export const DEEP_SCAN_IGNORED = new Set([
  ...REPOSITORY_SCAN_IGNORED,
  '.pnpm-home',
  'dist',
  'build',
  '.nuxt',
  'venv',
  'out',
  'coverage',
])

export interface ListedRepositoriesContext {
  readonly roots: readonly string[]
  readonly commons?: readonly string[]
}

export interface ProbeUnlistedHintOptions {
  readonly rules?: RepositoriesRules
  readonly listedRoots?: readonly string[]
  readonly listedCommons?: readonly string[]
  readonly topEntries?: readonly WorkspaceFsDirEntry[]
}

const hasSamePath = (list: readonly string[], candidate: string) => list.some(item => sameRepoPath(item, candidate))

function addUniquePath(list: string[], candidate: string): void {
  if (!hasSamePath(list, candidate)) list.push(candidate)
}

/**
 * Ultra-lightweight depth-2 probe checking whether unconfigured, non-hidden
 * depth-1 container directories hold at least one unlisted depth-2 repository.
 */
export async function probeUnlistedHint(
  fs: WorkspaceFileSystem,
  cwd: string,
  signal?: AbortSignal,
  options?: ProbeUnlistedHintOptions,
): Promise<UnlistedHint> {
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const rules = options?.rules ?? (await loadRepositoriesConfig(fs, cwdTarget, signal)).rules
  const configuredScanDirs = new Set(rules.scanDirectories)
  const configuredRepos = new Set(rules.repositories)
  const listedRoots = options?.listedRoots ?? []
  const listedCommons = options?.listedCommons ?? []

  let topEntries = options?.topEntries
  if (topEntries === undefined) {
    try {
      topEntries = await fs.listDir(cwdTarget, signal)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      return { directories: [] }
    }
  }

  const isHintCandidate = (entry: WorkspaceFsDirEntry) =>
    entry.type === 'directory' && !entry.name.startsWith('.') && !DEEP_SCAN_IGNORED.has(entry.name)

  const topCandidates = topEntries.filter(isHintCandidate)
  if (topCandidates.length > AUTO_DIR_CHILDREN_MAX) return { directories: [] }

  const hintDirs: string[] = []
  let containersInspected = 0
  let checks = 0

  for (const entry of topCandidates) {
    if (containersInspected >= UNLISTED_HINT_CONTAINER_MAX || checks >= UNLISTED_HINT_CHECK_MAX) break
    if (configuredScanDirs.has(entry.name) || !fs.contains(cwdTarget, entry.target)) continue

    const containerPath = fs.processPath(entry.target)
    if (hasSamePath(listedRoots, containerPath)) continue
    checks += 1
    if ((await markersAt(fs, containerPath, signal)).length > 0) continue

    containersInspected += 1
    let children
    try {
      children = await fs.listDir(entry.target, signal)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      continue
    }

    const childCandidates = children.filter(isHintCandidate)
    if (childCandidates.length > AUTO_DIR_CHILDREN_MAX) continue

    for (const child of childCandidates) {
      if (checks >= UNLISTED_HINT_CHECK_MAX) break
      if (!fs.contains(cwdTarget, child.target) || configuredRepos.has(`${entry.name}/${child.name}`)) continue

      const childPath = fs.processPath(child.target)
      if (hasSamePath(listedRoots, childPath)) continue
      checks += 1
      const available = await markersAt(fs, childPath, signal)
      if (available.length === 0) continue

      const checkout = await inspectVcsCheckout(fs, childPath, available, signal)
      if (checkout.linkedWorktree || checkout.commonDirs.some(dir => hasSamePath(listedCommons, dir))) continue

      hintDirs.push(entry.name)
      break
    }
  }

  hintDirs.sort((a, b) => a.localeCompare(b))
  return { directories: hintDirs }
}

/**
 * On-demand bounded BFS deep scan for unlisted Git and Jujutsu repositories
 * (zero subprocesses, prunes child repos, deduplicates worktrees, groups containers).
 */
export async function scanUnlistedRepositories(
  fs: WorkspaceFileSystem,
  cwd: string,
  listed: ListedRepositoriesContext,
  signal?: AbortSignal,
): Promise<UnlistedScanResult> {
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const canonicalCwd = fs.processPath(cwdTarget)

  const knownCommons: string[] = [...(listed.commons ?? [])]
  if (listed.commons === undefined) {
    for (const root of listed.roots) {
      const available = await markersAt(fs, root, signal)
      if (available.length === 0) continue
      const meta = await inspectVcsCheckout(fs, root, available, signal)
      for (const dir of meta.commonDirs) addUniquePath(knownCommons, dir)
    }
  }

  const candidates: Array<{ path: string; availableVcs: string[] }> = []
  let listings = 0
  let truncated = false
  let level: Array<{ target: WorkspaceFsTarget; depth: number }> = [{ target: cwdTarget, depth: 0 }]

  while (level.length > 0 && !truncated) {
    const next: typeof level = []
    for (const { target, depth } of level) {
      if (listings === UNLISTED_SCAN_DIRECTORY_MAX) {
        truncated = true
        break
      }
      listings += 1
      let entries
      try {
        entries = await fs.listDir(target, signal)
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error
        continue
      }

      const names = new Set(entries.map(entry => entry.name))
      const availableVcs = VCS_MARKERS.filter(({ marker }) => names.has(marker)).map(({ vcs }) => vcs)
      if (availableVcs.length > 0 && depth > 0) {
        candidates.push({ path: fs.processPath(target), availableVcs })
        continue
      }
      if (depth === UNLISTED_SCAN_DEPTH) continue

      for (const entry of entries) {
        if (entry.type === 'directory' && !DEEP_SCAN_IGNORED.has(entry.name) && fs.contains(cwdTarget, entry.target)) {
          next.push({ target: entry.target, depth: depth + 1 })
        }
      }
    }
    level = next
  }

  const seenPaths: string[] = [...listed.roots]
  const roots: UnlistedRoot[] = []

  for (const candidate of candidates) {
    if (roots.length === UNLISTED_SCAN_REPOSITORY_MAX) {
      truncated = true
      break
    }
    if (hasSamePath(seenPaths, candidate.path)) continue

    const meta = await inspectVcsCheckout(fs, candidate.path, candidate.availableVcs, signal)
    if (meta.commonDirs.some(dir => hasSamePath(knownCommons, dir))) continue

    let resolvedRoot = candidate.path
    if (meta.linkedWorktree) {
      if (meta.primaryRoot === null) continue
      let primaryTarget: WorkspaceFsTarget
      try {
        primaryTarget = await fs.resolve(meta.primaryRoot, { signal })
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error
        continue
      }
      if (!fs.contains(cwdTarget, primaryTarget)) continue
      resolvedRoot = fs.processPath(primaryTarget)
      if (hasSamePath(seenPaths, resolvedRoot)) continue
    }

    const rel = validateRelPath(relative(canonicalCwd, resolvedRoot).split(sep).join('/'))
    if (rel === undefined) continue
    for (const dir of meta.commonDirs) addUniquePath(knownCommons, dir)
    seenPaths.push(resolvedRoot)
    roots.push({ path: rel, vcs: candidate.availableVcs[0] })
  }

  return { roots, directories: groupUnlistedRoots(roots).directories, truncated }
}
