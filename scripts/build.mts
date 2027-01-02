/**
 * Compile src/ to dist/.
 *
 *   src/<path>.ts(x)  -> dist/<path>.js        ES module per source file (esbuild, no bundling)
 *   src/<path>.css    -> dist/<path>.css.js    ES module exporting the minified stylesheet text
 *                        dist/<path>.css.d.ts  declaration for the generated stylesheet module
 *   src/<path>.ts(x)  -> dist/<path>.d.ts      declarations (tsc)
 *
 *   node scripts/build.mts           write dist/
 *   node scripts/build.mts --check   fail when dist/ is missing or stale
 */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { transform }: typeof import('esbuild') = require('esbuild')
const ts: typeof import('typescript') = require('typescript')

const root = fileURLToPath(new URL('..', import.meta.url))
const src = join(root, 'src')
const dist = join(root, 'dist')
const tsc = require.resolve('typescript/bin/tsc')
const check = process.argv.includes('--check')

async function walk(dir: string, prefix = ''): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(dir, prefix), { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const nested = await Promise.all(entries.map(async entry => {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) return walk(dir, path)
    if (!entry.isFile()) throw new Error(`Unsupported file entry in ${dir}: ${path}`)
    return [path]
  }))
  return nested.flat().sort()
}

function rewriteSpecifier(specifier: string): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return specifier
  if (specifier.endsWith('.jsx')) return `${specifier.slice(0, -4)}.js`
  if (specifier.endsWith('.css')) return `${specifier}.js`
  return specifier
}

function rewriteSpecifiers(code: string): string {
  const { importedFiles } = ts.preProcessFile(code, true, true)
  const edits = importedFiles
    .map(file => {
      const next = rewriteSpecifier(file.fileName)
      if (next === file.fileName) return null
      const quote = code[file.pos]
      const start = file.pos + 1
      const end = start + file.fileName.length
      if ((quote !== "'" && quote !== '"') || code.slice(start, end) !== file.fileName || code[end] !== quote) {
        throw new Error(`Cannot rewrite non-literal module specifier ${JSON.stringify(file.fileName)} at offset ${file.pos}`)
      }
      return { start, end, next }
    })
    .filter((edit): edit is { start: number; end: number; next: string } => edit !== null)
    .sort((a, b) => b.start - a.start)
  let out = code
  for (const { start, end, next } of edits) {
    out = out.slice(0, start) + next + out.slice(end)
  }
  return out
}

async function compile(outDir: string): Promise<void> {
  const files = await walk(src)
  await Promise.all(files.map(async path => {
    const source = await readFile(join(src, path), 'utf8')
    if (path.endsWith('.css')) {
      const minified = await transform(source, {
        loader: 'css',
        minify: true,
        target: 'es2022',
        sourcefile: path,
      })
      const jsOut = join(outDir, `${path}.js`)
      const dtsOut = join(outDir, `${path}.d.ts`)
      await mkdir(dirname(jsOut), { recursive: true })
      await writeFile(jsOut, `export default ${JSON.stringify(minified.code.trimEnd())}\n`)
      await writeFile(dtsOut, 'declare const css: string\nexport default css\n')
      return
    }
    if (!/\.tsx?$/.test(path) || path.endsWith('.d.ts')) return
    const out = path.replace(/\.tsx?$/, '.js')
    const result = await transform(source, {
      loader: path.endsWith('.tsx') ? 'tsx' : 'ts',
      format: 'esm',
      target: 'es2022',
      jsx: 'automatic',
      sourcefile: path,
      legalComments: 'inline',
    })
    await mkdir(dirname(join(outDir, out)), { recursive: true })
    await writeFile(join(outDir, out), rewriteSpecifiers(result.code))
  }))
  execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json'), '--declarationDir', outDir], {
    cwd: root,
    stdio: 'inherit',
  })
  await Promise.all((await walk(outDir)).filter(path => path.endsWith('.d.ts')).map(async path => {
    const file = join(outDir, path)
    const original = await readFile(file, 'utf8')
    const rewritten = rewriteSpecifiers(original)
    if (rewritten !== original) await writeFile(file, rewritten)
  }))
}

async function snapshot(dir: string): Promise<Map<string, Buffer>> {
  const files = await walk(dir)
  return new Map(await Promise.all(files.map(async path => [path, await readFile(join(dir, path))] as const)))
}

if (check) {
  const stage = await mkdtemp(join(tmpdir(), 'workspace-repositories-check-'))
  try {
    await compile(stage)
    const [expected, actual] = await Promise.all([snapshot(stage), snapshot(dist)])
    const stale = [...new Set([...expected.keys(), ...actual.keys()])]
      .sort()
      .filter(key => !(actual.has(key) && expected.get(key)?.equals(actual.get(key) ?? Buffer.alloc(0))))
    for (const key of stale) console.error(`dist/${key} is missing, extra, or stale. Run pnpm run build.`)
    if (stale.length > 0) process.exitCode = 1
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
} else {
  await rm(dist, { recursive: true, force: true })
  await compile(dist)
}
