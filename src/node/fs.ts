/**
 * Narrow filesystem port compatible with DSH `ctx.fs`, `@miorin/repo-atelier`'s
 * `AtelierFileSystem`, and a built-in `node:fs/promises` adapter.
 */

import { lstat, mkdir, open, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve as resolvePath, sep } from 'node:path'

import { abortError, isAbortError, RepositoryConfigError } from '../core/errors.js'

export interface WorkspaceFsTarget {
  readonly targetKey: string
  readonly displayPath: string
}

export type WorkspaceFsVersion = string

export interface WorkspaceFsInfo {
  version: WorkspaceFsVersion
  type: 'file' | 'directory' | 'other'
  size?: number
}

export interface WorkspaceFsPathInfo {
  version: WorkspaceFsVersion
  type: 'file' | 'directory' | 'symlink' | 'other'
  size?: number
}

export interface WorkspaceFsDirEntry {
  name: string
  type: 'file' | 'directory' | 'other'
  target: WorkspaceFsTarget
  version?: WorkspaceFsVersion
  size?: number
}

export type WorkspaceFsWriteIntent =
  | { kind: 'createIfAbsent' }
  | { kind: 'replaceIfVersion'; version: WorkspaceFsVersion }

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
  return process.platform === 'win32'
    ? fold(a).toLowerCase() === fold(b).toLowerCase()
    : fold(a) === fold(b)
}

/** Whether an absolute path sits strictly below `root` at a path-component boundary. */
export function isPathWithin(root: string, path: string): boolean {
  const local = relative(root, path)
  return local !== '' && local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local)
}

function versionOf(info: { ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
  return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function withCode(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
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

/** Resolve the workspace directory, throwing `no-cwd` when unavailable. */
export async function requireCwdTarget(fs: WorkspaceFileSystem, cwd: string, signal?: AbortSignal): Promise<WorkspaceFsTarget> {
  try {
    return await fs.resolve(cwd, { signal })
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    throw new RepositoryConfigError('no-cwd', 'The workspace working directory is not available.')
  }
}

/** Standard `node:fs/promises`-backed {@link WorkspaceFileSystem} for standalone Node callers and tests. */
export function createNodeFileSystem(): WorkspaceFileSystem {
  const check = (signal?: AbortSignal) => { if (signal?.aborted) throw abortError() }

  return {
    async resolve(path, opts) {
      check(opts?.signal)
      const base = opts?.cwd === undefined ? resolvePath(path) : resolvePath(opts.cwd, path)
      const canonical = await resolveLexicalCanonical(base)
      return { targetKey: canonical, displayPath: canonical }
    },

    processPath: target => target.targetKey,
    contains: (parent, child) => sameRepoPath(parent.targetKey, child.targetKey) || isPathWithin(parent.targetKey, child.targetKey),

    async stat(target, signal) {
      check(signal)
      try {
        const info = await stat(target.targetKey)
        const type = info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other'
        return { version: versionOf(info), type, size: info.size }
      } catch (error) {
        if (isMissing(error)) return undefined
        throw error
      }
    },

    async lstat(path, opts, signal) {
      check(signal)
      const full = opts?.cwd === undefined ? resolvePath(path) : resolvePath(opts.cwd, path)
      try {
        const info = await lstat(full)
        const type = info.isSymbolicLink() ? 'symlink' : info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other'
        return { version: versionOf(info), type, size: info.size }
      } catch (error) {
        if (isMissing(error)) return undefined
        throw error
      }
    },

    async readBytes(target, signal, maxBytes) {
      check(signal)
      const handle = await open(target.targetKey, 'r')
      try {
        const info = await handle.stat()
        if (info.size > maxBytes) throw withCode('FS_TOO_LARGE', 'File exceeds maximum read size.')
        const buffer = Buffer.allocUnsafe(info.size)
        let offset = 0
        while (offset < info.size) {
          check(signal)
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
      check(signal)
      const entries: WorkspaceFsDirEntry[] = []
      for (const entry of await readdir(target.targetKey, { withFileTypes: true })) {
        check(signal)
        let canonical = resolvePath(target.targetKey, entry.name)
        let type: 'file' | 'directory' | 'other' = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other'
        if (entry.isSymbolicLink()) {
          try {
            canonical = await realpath(canonical)
            const info = await stat(canonical)
            type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
          } catch {
            type = 'other'
          }
        }
        entries.push({ name: entry.name, type, target: { targetKey: canonical, displayPath: canonical } })
      }
      return entries
    },

    async writeText(target, content, expected, signal, policy) {
      check(signal)
      const rootCanonical = await resolveLexicalCanonical(policy.workspaceRoot)
      const targetPath = target.targetKey
      if (!sameRepoPath(rootCanonical, targetPath) && !isPathWithin(rootCanonical, targetPath)) {
        throw withCode('FS_OUTSIDE_WORKSPACE', 'Write target escapes workspace root.')
      }
      const existing = await this.stat(target, signal)
      if (expected?.kind === 'createIfAbsent' && existing !== undefined) {
        throw withCode('FS_ALREADY_EXISTS', 'Target already exists.')
      }
      if (expected?.kind === 'replaceIfVersion') {
        if (existing === undefined) throw withCode('FS_NOT_OBSERVED', 'Target no longer exists.')
        if (existing.version !== expected.version) throw withCode('FS_STALE_VERSION', 'Target version changed.')
      }
      await mkdir(dirname(targetPath), { recursive: true })
      await writeFile(targetPath, content, { encoding: 'utf8', flag: expected?.kind === 'createIfAbsent' ? 'wx' : 'w' })
    },
  }
}
