/**
 * Pure-filesystem Git and Jujutsu repository marker and checkout inspection.
 *
 * Identifies repository roots, primary checkouts, submodules, linked Git
 * worktrees, and linked Jujutsu workspaces without spawning `git` or `jj`.
 */

import { basename, dirname, join, resolve } from 'node:path'

import { abortError, isAbortError } from '../core/errors.js'
import { VCS_MARKERS } from '../core/protocol.js'
import type { WorkspaceFileSystem } from './fs.js'
import { sameRepoPath } from './fs.js'

const POINTER_MAX_BYTES = 16 * 1024

/** Pure-FS inspection result for one discovered repository checkout. */
export interface CheckoutMetadata {
  /** True when the checkout is a linked Git worktree or linked Jujutsu workspace. */
  linkedWorktree: boolean
  /** Canonical primary store path (e.g. `.git` or `.jj/repo`), when readable. */
  commonDir: string | null
  /** Every readable canonical store path (both `.jj/repo` and `.git` for colocated checkouts). */
  commonDirs: string[]
  /** Canonical root directory of the owning primary checkout, when derivable from metadata. */
  primaryRoot: string | null
}

/** Resolve one absolute path via `fs`, returning `null` when absent or unreadable. */
export async function canonicalDirectory(
  fs: WorkspaceFileSystem,
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const target = await fs.resolve(path, { signal })
    const info = await fs.stat(target, signal)
    return info?.type === 'directory' ? fs.processPath(target) : null
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw abortError()
    return null
  }
}

/** Which registered VCS backends mark `directory` as a repository root, in precedence order. */
export async function markersAt(
  fs: WorkspaceFileSystem,
  directory: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const available: string[] = []
  for (const marker of VCS_MARKERS) {
    try {
      const found = await fs.lstat(join(directory, marker.marker), {}, signal)
      if (found !== undefined && found !== null) available.push(marker.vcs)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw abortError()
    }
  }
  return available
}

async function readSmallUtf8(
  fs: WorkspaceFileSystem,
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const target = await fs.resolve(path, { signal })
    const info = await fs.stat(target, signal)
    if (info?.type !== 'file' || (info.size !== undefined && info.size > POINTER_MAX_BYTES)) return null
    const bytes = await fs.readBytes(target, signal, POINTER_MAX_BYTES)
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return text.includes('\0') ? null : text
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw abortError()
    return null
  }
}

interface BackendCheckoutInfo {
  linkedWorktree: boolean
  commonDir: string | null
  primaryRoot: string | null
}

/**
 * Inspect a Git `.git` directory or gitfile without invoking `git`.
 *
 * - `.git` directory: primary checkout; `commonDir` is `.git`.
 * - `.git` file (`gitdir: <path>`):
 *   - Linked worktree: `<gitdir>/commondir` points back to the main `.git` dir,
 *     and `<gitdir>` sits under `<commonDir>/worktrees/<name>`.
 *   - Submodule: `<gitdir>` sits under `.../modules/...` without a worktree
 *     `commondir`, so it is a distinct primary checkout, not a linked worktree.
 */
async function inspectGitCheckout(
  fs: WorkspaceFileSystem,
  directory: string,
  signal?: AbortSignal,
): Promise<BackendCheckoutInfo | null> {
  const dotGit = join(directory, '.git')
  let entry
  try {
    entry = await fs.lstat(dotGit, {}, signal)
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw abortError()
    return null
  }
  if (entry === undefined || entry === null) return null

  if (entry.type === 'directory') {
    const commonDir = await canonicalDirectory(fs, dotGit, signal)
    return { linkedWorktree: false, commonDir, primaryRoot: directory }
  }

  if (entry.type === 'symlink') {
    const commonDir = await canonicalDirectory(fs, dotGit, signal)
    if (commonDir !== null) return { linkedWorktree: false, commonDir, primaryRoot: directory }
  }

  const text = await readSmallUtf8(fs, dotGit, signal)
  if (text === null) return { linkedWorktree: false, commonDir: null, primaryRoot: directory }
  const firstLine = text.split(/\r?\n/u, 1)[0] ?? ''
  const match = /^gitdir:\s*(.+)$/u.exec(firstLine)
  if (match === null) return { linkedWorktree: false, commonDir: null, primaryRoot: directory }

  const rawGitDir = match[1].trim()
  if (rawGitDir === '') return { linkedWorktree: false, commonDir: null, primaryRoot: directory }
  const gitDir = await canonicalDirectory(fs, resolve(directory, rawGitDir), signal)
  if (gitDir === null) return { linkedWorktree: false, commonDir: null, primaryRoot: null }

  const commonText = await readSmallUtf8(fs, join(gitDir, 'commondir'), signal)
  if (commonText !== null) {
    const relCommon = commonText.trim()
    const commonDir = relCommon === '' ? null : await canonicalDirectory(fs, resolve(gitDir, relCommon), signal)
    const isWorktreeEntry = commonDir !== null
      && sameRepoPath(dirname(gitDir), join(commonDir, 'worktrees'))
    if (isWorktreeEntry) {
      const primaryRoot = basename(commonDir) === '.git' ? dirname(commonDir) : null
      return { linkedWorktree: true, commonDir, primaryRoot }
    }
    return { linkedWorktree: false, commonDir: commonDir ?? gitDir, primaryRoot: directory }
  }

  // Submodule or standalone `--separate-git-dir`: distinct repository checkout.
  return { linkedWorktree: false, commonDir: gitDir, primaryRoot: directory }
}

/**
 * Inspect a Jujutsu `.jj/repo` directory or workspace pointer file without invoking `jj`.
 *
 * Primary `.jj/repo` is a directory; a linked Jujutsu workspace stores a path
 * relative to `.jj` (or an absolute path) in a regular `.jj/repo` file.
 */
async function inspectJjCheckout(
  fs: WorkspaceFileSystem,
  directory: string,
  signal?: AbortSignal,
): Promise<BackendCheckoutInfo | null> {
  const jjDir = await canonicalDirectory(fs, join(directory, '.jj'), signal)
  if (jjDir === null) return null

  const repoPath = join(jjDir, 'repo')
  let entry
  try {
    entry = await fs.lstat(repoPath, {}, signal)
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw abortError()
    return null
  }
  if (entry === undefined || entry === null) return null

  if (entry.type === 'directory') {
    const commonDir = await canonicalDirectory(fs, repoPath, signal)
    return { linkedWorktree: false, commonDir, primaryRoot: directory }
  }

  const pointer = await readSmallUtf8(fs, repoPath, signal)
  if (pointer === null || pointer === '') {
    return { linkedWorktree: false, commonDir: null, primaryRoot: directory }
  }
  const commonDir = await canonicalDirectory(fs, resolve(jjDir, pointer), signal)
  if (commonDir === null) return { linkedWorktree: true, commonDir: null, primaryRoot: null }
  const primaryRoot = basename(commonDir) === 'repo' && basename(dirname(commonDir)) === '.jj'
    ? dirname(dirname(commonDir))
    : null
  return { linkedWorktree: true, commonDir, primaryRoot }
}

/**
 * Inspect filesystem metadata for a repository checkout supporting Git, Jujutsu,
 * and colocated Git+Jujutsu repositories without spawning subprocesses.
 */
export async function inspectVcsCheckout(
  fs: WorkspaceFileSystem,
  directory: string,
  availableVcs: readonly string[],
  signal?: AbortSignal,
): Promise<CheckoutMetadata> {
  const jj = availableVcs.includes('jujutsu') ? await inspectJjCheckout(fs, directory, signal) : null
  const git = availableVcs.includes('git') ? await inspectGitCheckout(fs, directory, signal) : null

  const commonDirs: string[] = []
  for (const candidate of [jj?.commonDir, git?.commonDir]) {
    if (candidate != null && !commonDirs.some(existing => sameRepoPath(existing, candidate))) {
      commonDirs.push(candidate)
    }
  }

  const primary = jj ?? git
  const linkedWorktree = jj !== null && git !== null
    ? (jj.linkedWorktree || git.linkedWorktree)
    : (primary?.linkedWorktree ?? false)
  const commonDir = commonDirs[0] ?? null
  const primaryRoot = primary?.primaryRoot ?? git?.primaryRoot ?? jj?.primaryRoot ?? null

  return { linkedWorktree, commonDir, commonDirs, primaryRoot }
}
