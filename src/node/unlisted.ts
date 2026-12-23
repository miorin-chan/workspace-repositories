/**
 * Pure-filesystem unlisted repository discovery:
 *
 * 1. {@link probeUnlistedHint}: ultra-light depth-2 check (capped at 32 depth-1
 *    containers and 256 marker checks, short-circuiting each container after 1 hit)
 *    for quiet, non-blocking workspace hints.
 * 2. {@link scanUnlistedRepositories}: on-demand manual BFS deep scan that skips
 *    build/cache trees, prunes inside discovered child repositories, deduplicates
 *    linked Git worktrees and Jujutsu workspaces via pure FS metadata (zero
 *    subprocesses), and groups multi-repo parent containers for one-click
 *    `scanDirectories` addition.
 */

import { relative, sep } from 'node:path'

import { isAbortError } from '../core/errors.js'
import {
  UNLISTED_HINT_CHECK_MAX,
  UNLISTED_HINT_CONTAINER_MAX,
  UNLISTED_SCAN_DEPTH,
  UNLISTED_SCAN_DIRECTORY_MAX,
  UNLISTED_SCAN_REPOSITORY_MAX,
} from '../core/limits.js'
import { validateRelPath } from '../core/paths.js'
import { groupUnlistedRoots } from '../core/protocol.js'
import type { RepositoriesRules, UnlistedHint, UnlistedRoot, UnlistedScanResult } from '../core/protocol.js'
import type { RepositoriesConfigOptions } from './config.js'
import { loadRepositoriesConfig } from './config.js'
import { requireCwdTarget } from './discovery.js'
import type { WorkspaceFileSystem, WorkspaceFsTarget } from './fs.js'
import { sameRepoPath } from './fs.js'
import { inspectVcsCheckout, markersAt } from './vcs-metadata.js'

/** Build, dependency, and cache directories skipped by both hint probes and manual deep scans. */
export const DEEP_SCAN_IGNORED = new Set([
  '.git',
  '.jj',
  'node_modules',
  '.pnpm-store',
  '.pnpm-home',
  'target',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'out',
  'coverage',
])

/** Already-known repositories excluded from unlisted scan results. */
export interface ListedRepositoriesContext {
  /** Absolute paths of currently discovered repository roots. */
  readonly roots: readonly string[]
  /** Canonical common store paths (`.git` or `.jj/repo`) of already-listed checkouts. */
  readonly commons?: readonly string[]
}

/** Optional pre-loaded workspace context to avoid redundant reads during {@link probeUnlistedHint}. */
export interface ProbeUnlistedHintOptions extends RepositoriesConfigOptions {
  readonly rules?: RepositoriesRules
  readonly listedRoots?: readonly string[]
  readonly listedCommons?: readonly string[]
}

/**
 * Ultra-lightweight depth-2 probe checking whether unconfigured, non-hidden,
 * non-ignored depth-1 container directories hold at least one unlisted depth-2
 * repository. Each container short-circuits immediately on its first hit.
 */
export async function probeUnlistedHint(
  fs: WorkspaceFileSystem,
  cwd: string,
  signal?: AbortSignal,
  options?: ProbeUnlistedHintOptions,
): Promise<UnlistedHint> {
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const canonicalCwd = fs.processPath(cwdTarget)
  const rules = options?.rules ?? (await loadRepositoriesConfig(fs, cwdTarget, signal, options)).rules
  const configuredScanDirs = new Set(rules.scanDirectories)
  const configuredRepos = new Set(rules.repositories)
  const listedRoots = options?.listedRoots ?? []
  const listedCommons = options?.listedCommons ?? []

  let topEntries
  try {
    topEntries = await fs.listDir(cwdTarget, signal)
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    return { directories: [] }
  }

  const hintDirs: string[] = []
  let containersInspected = 0
  let checks = 0

  for (const entry of topEntries) {
    if (containersInspected >= UNLISTED_HINT_CONTAINER_MAX || checks >= UNLISTED_HINT_CHECK_MAX) break
    if (entry.type !== 'directory') continue
    if (entry.name.startsWith('.') || DEEP_SCAN_IGNORED.has(entry.name)) continue
    if (configuredScanDirs.has(entry.name)) continue
    if (!fs.contains(cwdTarget, entry.target)) continue

    const containerPath = fs.processPath(entry.target)
    if (listedRoots.some(root => sameRepoPath(root, containerPath))) continue

    // If depth-1 itself is a repository, default discovery already covers it.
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

    for (const child of children) {
      if (checks >= UNLISTED_HINT_CHECK_MAX) break
      if (child.type !== 'directory') continue
      if (child.name.startsWith('.') || DEEP_SCAN_IGNORED.has(child.name)) continue
      if (!fs.contains(cwdTarget, child.target)) continue

      const rel = `${entry.name}/${child.name}`
      if (configuredRepos.has(rel)) continue
      const childPath = fs.processPath(child.target)
      if (listedRoots.some(root => sameRepoPath(root, childPath))) continue

      checks += 1
      const available = await markersAt(fs, childPath, signal)
      if (available.length === 0) continue

      const checkout = await inspectVcsCheckout(fs, childPath, available, signal)
      if (checkout.linkedWorktree) continue
      if (checkout.commonDirs.some(dir => listedCommons.some(known => sameRepoPath(known, dir)))) continue

      hintDirs.push(entry.name)
      break
    }
  }

  // Keep deterministic alphabetical order.
  hintDirs.sort((a, b) => a.localeCompare(b))
  // Unused variable guard for canonicalCwd if needed in future containment refinements.
  void canonicalCwd
  return { directories: hintDirs }
}

/**
 * On-demand bounded BFS deep scan for unlisted Git and Jujutsu repositories.
 *
 * - Skips build, dependency, and cache directories ({@link DEEP_SCAN_IGNORED}).
 * - Stops descending into a directory once a child repository root is hit (`depth >= 1`).
 * - Resolves linked Git worktrees and Jujutsu workspaces purely from filesystem
 *   metadata (zero subprocesses) and excludes checkouts sharing a listed store or
 *   whose primary checkout sits outside `cwd`.
 * - Groups multi-repository parent directories for one-click `scanDirectories` setup.
 */
export async function scanUnlistedRepositories(
  fs: WorkspaceFileSystem,
  cwd: string,
  listed: ListedRepositoriesContext,
  signal?: AbortSignal,
): Promise<UnlistedScanResult> {
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const canonicalCwd = fs.processPath(cwdTarget)

  // Collect common dirs for all already-listed roots when the caller didn't precompute them.
  const knownCommons: string[] = [...(listed.commons ?? [])]
  if (listed.commons === undefined) {
    for (const root of listed.roots) {
      const available = await markersAt(fs, root, signal)
      if (available.length === 0) continue
      const meta = await inspectVcsCheckout(fs, root, available, signal)
      for (const dir of meta.commonDirs) {
        if (!knownCommons.some(existing => sameRepoPath(existing, dir))) knownCommons.push(dir)
      }
    }
  }

  const candidates: Array<{ readonly path: string; readonly availableVcs: string[] }> = []
  let listings = 0
  let truncated = false
  let level: Array<{ readonly target: WorkspaceFsTarget; readonly depth: number }> = [{ target: cwdTarget, depth: 0 }]

  while (level.length > 0) {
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

      const path = fs.processPath(target)
      const names = new Set(entries.map(entry => entry.name))
      const availableVcs: string[] = []
      if (names.has('.jj')) availableVcs.push('jujutsu')
      if (names.has('.git')) availableVcs.push('git')

      if (availableVcs.length > 0 && depth > 0) {
        candidates.push({ path, availableVcs })
        // Prune source subtrees of discovered child repositories to avoid wasting budget.
        continue
      }
      if (depth === UNLISTED_SCAN_DEPTH) continue

      for (const entry of entries) {
        if (entry.type !== 'directory' || DEEP_SCAN_IGNORED.has(entry.name) || !fs.contains(cwdTarget, entry.target)) {
          continue
        }
        next.push({ target: entry.target, depth: depth + 1 })
      }
    }
    if (truncated) break
    level = next
  }

  const seenPaths: string[] = [...listed.roots]
  const roots: UnlistedRoot[] = []

  for (const candidate of candidates) {
    if (roots.length === UNLISTED_SCAN_REPOSITORY_MAX) {
      truncated = true
      break
    }
    if (seenPaths.some(existing => sameRepoPath(existing, candidate.path))) continue

    const meta = await inspectVcsCheckout(fs, candidate.path, candidate.availableVcs, signal)
    if (meta.commonDirs.some(dir => knownCommons.some(known => sameRepoPath(known, dir)))) {
      continue
    }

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
      if (seenPaths.some(existing => sameRepoPath(existing, resolvedRoot))) continue
    }

    const rel = validateRelPath(relative(canonicalCwd, resolvedRoot).split(sep).join('/'))
    if (rel === undefined) continue

    for (const dir of meta.commonDirs) {
      if (!knownCommons.some(existing => sameRepoPath(existing, dir))) knownCommons.push(dir)
    }
    seenPaths.push(resolvedRoot)
    roots.push({ path: rel, vcs: candidate.availableVcs[0] })
  }

  const { directories } = groupUnlistedRoots(roots)
  return { roots, directories, truncated }
}
