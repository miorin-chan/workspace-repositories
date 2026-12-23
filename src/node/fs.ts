/**
 * Narrow filesystem port compatible with DSH `ctx.fs`, `@miorin/repo-atelier`'s
 * `AtelierFileSystem`, and a built-in `node:fs/promises` adapter.
 */

import { lstat, mkdir, open, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve as resolvePath, sep } from 'node:path'

import { abortError, isAbortError } from '../core/errors.js'

/** A resolved filesystem location. */
export interface WorkspaceFsTarget {
  readonly targetKey: string
  readonly displayPath: string
}

/** Opaque freshness token of one filesystem entry. */
export type WorkspaceFsVersion = string

/** Metadata about a resolved target. */
export interface WorkspaceFsInfo {
  version: WorkspaceFsVersion
  type: 'file' | 'directory' | 'other'
  size?: number
}

/** Metadata about a path without following its final symbolic link. */
export interface WorkspaceFsPathInfo {
  version: WorkspaceFsVersion
  type: 'file' | 'directory' | 'symlink' | 'other'
  size?: number
}

/** One direct child of a listed directory. */
export interface WorkspaceFsDirEntry {
  name: string
  type: 'file' | 'directory' | 'other'
  target: WorkspaceFsTarget
  version?: WorkspaceFsVersion
  size?: number
}

/** Freshness guard of one full-file write. */
export type WorkspaceFsWriteIntent =
  | { kind: 'createIfAbsent' }
  | { kind: 'replaceIfVersion'; version: WorkspaceFsVersion }

/** Containment policy one write executes under. */
export interface WorkspaceFsWritePolicy {
  mode: 'workspace-write'
  workspaceRoot: string
  scope?: string
}

/** Narrow filesystem capability required by `@miorin/workspace-repositories/node`. */
export interface WorkspaceFileSystem {
  resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<WorkspaceFsTarget>
  processPath(target: WorkspaceFsTarget): string
  contains(parent: WorkspaceFsTarget, child: WorkspaceFsTarget): boolean
  stat(target: WorkspaceFsTarget, signal?: AbortSignal): Promise<WorkspaceFsInfo | undefined>
  lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<WorkspaceFsPathInfo | undefined>
  readBytes(target: WorkspaceFsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
  listDir(target: WorkspaceFsTarget, signal?: AbortSignal): Promise<WorkspaceFsDirEntry[]>
  writeText(
    target: WorkspaceFsTarget,
    content: string,
    expected: WorkspaceFsWriteIntent | undefined,
    signal: AbortSignal | undefined,
    policy: WorkspaceFsWritePolicy,
  ): Promise<unknown>
}

/** Compare two absolute directory paths, folding separators and case on Windows. */
export function sameRepoPath(a: string, b: string): boolean {
  const fold = (value: string) => resolvePath(value, '.').replace(/[\\/]+$/u, '')
  if (process.platform === 'win32') return fold(a).toLowerCase() === fold(b).toLowerCase()
  return fold(a) === fold(b)
}

/** Whether an absolute path sits strictly below `root` at a path-component boundary. */
export function isPathWithin(root: string, path: string): boolean {
  const local = relative(root, path)
  return local !== '' && local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local)
}

/** Convert a native `fs.Stats` entry to a stable version token. */
function versionOf(info: { ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
  return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
}

function classifyStat(info: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink?(): boolean }, checkLink: boolean): 'file' | 'directory' | 'symlink' | 'other' {
  if (checkLink && info.isSymbolicLink?.()) return 'symlink'
  if (info.isFile()) return 'file'
  if (info.isDirectory()) return 'directory'
  return 'other'
}

function withErrorCode(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

async function resolveLexicalCanonical(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    const parent = dirname(path)
    if (parent === path) return resolvePath(path)
    const canonicalParent = await resolveLexicalCanonical(parent)
    const tail = path.slice(parent.length).replace(/^[\\/]+/u, '')
    return tail === '' ? canonicalParent : resolvePath(canonicalParent, tail)
  }
}

/** Standard `node:fs/promises`-backed {@link WorkspaceFileSystem} for standalone Node callers and tests. */
export function createNodeFileSystem(): WorkspaceFileSystem {
  const checkSignal = (signal?: AbortSignal) => {
    if (signal?.aborted) throw abortError()
  }

  return {
    async resolve(path, opts) {
      checkSignal(opts?.signal)
      const base = opts?.cwd === undefined ? resolvePath(path) : resolvePath(opts.cwd, path)
      const canonical = await resolveLexicalCanonical(base)
      return { targetKey: canonical, displayPath: canonical }
    },

    processPath(target) {
      return target.targetKey
    },

    contains(parent, child) {
      return sameRepoPath(parent.targetKey, child.targetKey) || isPathWithin(parent.targetKey, child.targetKey)
    },

    async stat(target, signal) {
      checkSignal(signal)
      try {
        const info = await stat(target.targetKey)
        const type = classifyStat(info, false)
        return { version: versionOf(info), type: type === 'symlink' ? 'other' : type, size: info.size }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined
        if (isAbortError(error)) throw error
        throw error
      }
    },

    async lstat(path, opts, signal) {
      checkSignal(signal)
      const full = opts?.cwd === undefined ? resolvePath(path) : resolvePath(opts.cwd, path)
      try {
        const info = await lstat(full)
        return { version: versionOf(info), type: classifyStat(info, true), size: info.size }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined
        if (isAbortError(error)) throw error
        throw error
      }
    },

    async readBytes(target, signal, maxBytes) {
      checkSignal(signal)
      const handle = await open(target.targetKey, 'r')
      try {
        const info = await handle.stat()
        if (info.size > maxBytes) throw withErrorCode('FS_TOO_LARGE', 'File exceeds maximum read size.')
        const buffer = Buffer.allocUnsafe(info.size)
        let offset = 0
        while (offset < info.size) {
          checkSignal(signal)
          const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        return new Uint8Array(buffer.buffer, buffer.byteOffset, offset)
      } finally {
        await handle.close()
      }
    },

    async listDir(target, signal) {
      checkSignal(signal)
      const raw = await readdir(target.targetKey, { withFileTypes: true })
      const entries: WorkspaceFsDirEntry[] = []
      for (const entry of raw) {
        checkSignal(signal)
        const childPath = resolvePath(target.targetKey, entry.name)
        let type: 'file' | 'directory' | 'other' = 'other'
        let canonical = childPath
        if (entry.isDirectory()) {
          type = 'directory'
        } else if (entry.isFile()) {
          type = 'file'
        } else if (entry.isSymbolicLink()) {
          try {
            canonical = await realpath(childPath)
            const info = await stat(canonical)
            type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
          } catch {
            type = 'other'
          }
        }
        entries.push({
          name: entry.name,
          type,
          target: { targetKey: canonical, displayPath: canonical },
        })
      }
      return entries
    },

    async writeText(target, content, expected, signal, policy) {
      checkSignal(signal)
      const rootCanonical = await resolveLexicalCanonical(policy.workspaceRoot)
      const targetPath = target.targetKey
      if (!sameRepoPath(rootCanonical, targetPath) && !isPathWithin(rootCanonical, targetPath)) {
        throw withErrorCode('FS_OUTSIDE_WORKSPACE', 'Write target escapes workspace root.')
      }

      const existing = await this.stat(target, signal)
      if (expected?.kind === 'createIfAbsent' && existing !== undefined) {
        throw withErrorCode('FS_ALREADY_EXISTS', 'Target already exists.')
      }
      if (expected?.kind === 'replaceIfVersion') {
        if (existing === undefined) throw withErrorCode('FS_NOT_OBSERVED', 'Target no longer exists.')
        if (existing.version !== expected.version) throw withErrorCode('FS_STALE_VERSION', 'Target version changed.')
      }

      await mkdir(dirname(targetPath), { recursive: true })
      await writeFile(targetPath, content, { encoding: 'utf8', flag: expected?.kind === 'createIfAbsent' ? 'wx' : 'w' })
    },
  }
}
