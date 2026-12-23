/**
 * Pure-filesystem Git and Jujutsu repository marker and checkout inspection.
 *
 * Identifies repository roots, primary checkouts, submodules, linked Git
 * worktrees, and linked Jujutsu workspaces without spawning `git` or `jj`.
 */

import { basename, dirname, join, resolve } from 'node:path'

import { abortError, isAbortError } from '../core/errors.js'
import { VCS_MARKERS } from '../core/protocol.js'
import type { WorkspaceFileSystem, WorkspaceFsPathInfo } from './fs.js'
import { sameRepoPath } from './fs.js'

const POINTER_MAX_BYTES = 16 * 1024

export interface CheckoutMetadata {
  /** True when the checkout is a linked Git worktree or linked Jujutsu workspace. */
  linkedWorktree: boolean
  /** Canonical primary store path (`.git` or `.jj/repo`), when readable. */
  commonDir: string | null
  /** Every readable canonical store path (both `.jj/repo` and `.git` for colocated checkouts). */
  commonDirs: string[]
  /** Canonical root directory of the owning primary checkout, when derivable from metadata. */
  primaryRoot: string | null
}

async function safeLstat(fs: WorkspaceFileSystem, path: string, signal?: AbortSignal): Promise<WorkspaceFsPathInfo | undefined> {
  try {
    return (await fs.lstat(path, {}, signal)) ?? undefined
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw abortError()
    return undefined
  }
}

/** Resolve one absolute directory path via `fs`, returning `null` when absent or unreadable. */
export async function canonicalDirectory(fs: WorkspaceFileSystem, path: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const target = await fs.resolve(path, { signal })
    return (await fs.stat(target, signal))?.type === 'directory' ? fs.processPath(target) : null
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw abortError()
    return null
  }
}

/** Which registered VCS backends mark `directory` as a repository root, in precedence order. */
export async function markersAt(fs: WorkspaceFileSystem, directory: string, signal?: AbortSignal): Promise<string[]> {
  const available: string[] = []
  for (const { vcs, marker } of VCS_MARKERS) {
    if (await safeLstat(fs, join(directory, marker), signal) !== undefined) available.push(vcs)
  }
  return available
}

async function readSmallUtf8(fs: WorkspaceFileSystem, path: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const target = await fs.resolve(path, { signal })
    const info = await fs.stat(target, signal)
    if (info?.type !== 'file' || (info.size !== undefined && info.size > POINTER_MAX_BYTES)) return null
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await fs.readBytes(target, signal, POINTER_MAX_BYTES))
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

/** Inspect `.git` directory or gitfile without invoking `git` (distinguishes worktrees from submodules). */
async function inspectGitCheckout(fs: WorkspaceFileSystem, directory: string, signal?: AbortSignal): Promise<BackendCheckoutInfo | null> {
  const dotGit = join(directory, '.git')
  const entry = await safeLstat(fs, dotGit, signal)
  if (entry === undefined) return null

  if (entry.type === 'directory' || entry.type === 'symlink') {
    const commonDir = await canonicalDirectory(fs, dotGit, signal)
    if (entry.type === 'directory' || commonDir !== null) {
      return { linkedWorktree: false, commonDir, primaryRoot: directory }
    }
  }

  const text = await readSmallUtf8(fs, dotGit, signal)
  const rawGitDir = /^gitdir:\s*(.+)$/u.exec(text?.split(/\r?\n/u, 1)[0] ?? '')?.[1].trim() ?? ''
  if (rawGitDir === '') return { linkedWorktree: false, commonDir: null, primaryRoot: directory }

  const gitDir = await canonicalDirectory(fs, resolve(directory, rawGitDir), signal)
  if (gitDir === null) return { linkedWorktree: false, commonDir: null, primaryRoot: null }

  const relCommon = (await readSmallUtf8(fs, join(gitDir, 'commondir'), signal))?.trim() ?? ''
  if (relCommon !== '') {
    const commonDir = await canonicalDirectory(fs, resolve(gitDir, relCommon), signal)
    if (commonDir !== null && sameRepoPath(dirname(gitDir), join(commonDir, 'worktrees'))) {
      return { linkedWorktree: true, commonDir, primaryRoot: basename(commonDir) === '.git' ? dirname(commonDir) : null }
    }
    return { linkedWorktree: false, commonDir: commonDir ?? gitDir, primaryRoot: directory }
  }

  return { linkedWorktree: false, commonDir: gitDir, primaryRoot: directory }
}

/** Inspect `.jj/repo` directory or workspace pointer file without invoking `jj`. */
async function inspectJjCheckout(fs: WorkspaceFileSystem, directory: string, signal?: AbortSignal): Promise<BackendCheckoutInfo | null> {
  const jjDir = await canonicalDirectory(fs, join(directory, '.jj'), signal)
  if (jjDir === null) return null

  const repoPath = join(jjDir, 'repo')
  const entry = await safeLstat(fs, repoPath, signal)
  if (entry === undefined) return null

  if (entry.type === 'directory') {
    return { linkedWorktree: false, commonDir: await canonicalDirectory(fs, repoPath, signal), primaryRoot: directory }
  }

  const pointer = await readSmallUtf8(fs, repoPath, signal)
  if (!pointer) return { linkedWorktree: false, commonDir: null, primaryRoot: directory }
  const commonDir = await canonicalDirectory(fs, resolve(jjDir, pointer), signal)
  if (commonDir === null) return { linkedWorktree: true, commonDir: null, primaryRoot: null }
  const primaryRoot = basename(commonDir) === 'repo' && basename(dirname(commonDir)) === '.jj'
    ? dirname(dirname(commonDir))
    : null
  return { linkedWorktree: true, commonDir, primaryRoot }
}

/** Inspect filesystem metadata for Git, Jujutsu, and colocated checkouts without spawning subprocesses. */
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
  return {
    linkedWorktree: jj !== null && git !== null ? (jj.linkedWorktree || git.linkedWorktree) : (primary?.linkedWorktree ?? false),
    commonDir: commonDirs[0] ?? null,
    commonDirs,
    primaryRoot: primary?.primaryRoot ?? git?.primaryRoot ?? jj?.primaryRoot ?? null,
  }
}
