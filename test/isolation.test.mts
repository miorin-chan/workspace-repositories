import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as reactEntry from '../dist/react/index.js'
import { WORKSPACE_REPO_DICTIONARIES } from '../dist/react/locales.js'

const require = createRequire(import.meta.url)
const ts: typeof import('typescript') = require('typescript')

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const NON_ENGLISH_LOCALES = ['zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru'] as const
const ALL_LOCALES = ['en', ...NON_ENGLISH_LOCALES] as const
const NODE_LEAK_PATTERN = /\bNodeJS\.|\bBuffer\b|<reference types="node"|\bprocess\./u

function filesUnder(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
}

function specifiersOf(source: string): string[] {
  const info = ts.preProcessFile(source, true, true)
  return [
    ...info.importedFiles.map(file => file.fileName),
    ...info.referencedFiles.map(file => file.fileName),
    ...info.typeReferenceDirectives.map(file => file.fileName),
  ]
}

function graphOf(entry: string): { files: string[]; bare: Set<string> } {
  const seen = new Set<string>()
  const bare = new Set<string>()
  const pending = [entry]
  while (pending.length > 0) {
    const file = pending.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    for (const specifier of specifiersOf(readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.')) {
        bare.add(specifier)
        continue
      }
      const target = resolve(dirname(file), specifier)
      const candidates = file.endsWith('.d.ts') ? [target.replace(/\.js$/u, '.d.ts'), target] : [target]
      const found = candidates.find(candidate => existsSync(candidate))
      assert.ok(found !== undefined, `${file} imports missing ${specifier}`)
      pending.push(found)
    }
  }
  return { files: [...seen], bare }
}

test('sources, tests, dist, and manifest import nothing from @deepseek-ai', () => {
  const offenders = ['src', 'test', 'dist']
    .flatMap(filesUnder)
    .filter(file => /\.(?:m?ts|tsx|js)$/u.test(file))
    .filter(file => specifiersOf(readFileSync(file, 'utf8')).some(specifier => specifier.startsWith('@deepseek-ai/')))
  assert.deepEqual(offenders, [])
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const dependencies = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
    .flatMap(field => Object.keys(manifest[field] ?? {}))
  assert.deepEqual(dependencies.filter(name => name.startsWith('@deepseek-ai/')), [])
})

test('every js and d.ts file under dist/core and dist/react stays isolated from node and @deepseek-ai', () => {
  const distNode = `${join('dist', 'node')}`
  const files = ['dist/core', 'dist/react']
    .flatMap(filesUnder)
    .filter(file => file.endsWith('.js') || file.endsWith('.d.ts'))
  assert.ok(files.length > 0)
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const specifiers = specifiersOf(text)
    assert.deepEqual(specifiers.filter(s => s.startsWith('@deepseek-ai/')), [], file)
    assert.deepEqual(specifiers.filter(s => s.startsWith('node:') || s === 'node'), [], file)
    for (const specifier of specifiers.filter(s => s.startsWith('.'))) {
      const target = resolve(dirname(file), specifier)
      assert.equal(target.includes(distNode), false, `${file} reaches ${target}`)
    }
    assert.doesNotMatch(text, NODE_LEAK_PATTERN, file)
  }
})

test('core and react entry graphs load no Node module and no node-layer module', () => {
  for (const entry of ['dist/core/index.js', 'dist/react/index.js', 'dist/core/index.d.ts', 'dist/react/index.d.ts']) {
    const { files, bare } = graphOf(join(ROOT, entry))
    assert.deepEqual([...bare].filter(specifier => specifier.startsWith('node:')), [], entry)
    assert.deepEqual(files.filter(file => file.includes(`${join('dist', 'node')}`)), [], entry)
  }
  const { bare, files } = graphOf(join(ROOT, 'dist/react/index.js'))
  assert.deepEqual([...bare].sort(), [
    '@miorin/workbench-ui/dialog',
    '@miorin/workbench-ui/primitives',
    '@miorin/workbench-ui/theme',
    '@miorin/workbench-ui/tooltip',
    'react',
    'react/jsx-runtime',
  ])
  assert.equal(files.includes(join(ROOT, 'dist/react/locales.js')), false)
  for (const locale of NON_ENGLISH_LOCALES) {
    assert.equal(files.includes(join(ROOT, `dist/react/locales/${locale}.js`)), false, locale)
  }
  assert.equal(files.includes(join(ROOT, 'dist/react/locales/en.js')), true)
  assert.equal('WORKSPACE_REPO_DICTIONARIES' in reactEntry, false)
  assert.equal('provideWorkspaceRepositoryPrimitives' in reactEntry, false)
  assert.equal(typeof reactEntry.WorkspaceRepositoriesProvider, 'function')
  assert.equal(typeof reactEntry.useWorkspaceRepositoryPrimitives, 'function')
})

test('build emits minified css modules and matching .css.d.ts declarations', () => {
  const cssSource = readFileSync(join(ROOT, 'src/react/styles.css'), 'utf8')
  const cssJs = readFileSync(join(ROOT, 'dist/react/styles.css.js'), 'utf8')
  const cssDts = readFileSync(join(ROOT, 'dist/react/styles.css.d.ts'), 'utf8')
  assert.ok(cssJs.length < cssSource.length, 'dist/react/styles.css.js should be minified')
  assert.equal(cssDts, 'declare const css: string\nexport default css\n')
})

test('all 8 locale modules match aggregator dictionaries, required keys, and placeholders', async () => {
  const en = WORKSPACE_REPO_DICTIONARIES.en
  const requiredKeys = Object.keys(en).filter(key => !/\.(?:one|few|many)$/u.test(key))
  const placeholdersOf = (text: string) => [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/gu)].map(m => m[1]).sort()

  for (const locale of ALL_LOCALES) {
    const mod = await import(`../dist/react/locales/${locale}.js`) as { default: Readonly<Record<string, string>> }
    const dict = mod.default
    assert.equal(Object.isFrozen(dict), true, `${locale} default export should be frozen`)
    assert.equal(dict, WORKSPACE_REPO_DICTIONARIES[locale], `${locale} module should back aggregator entry`)
    for (const key of requiredKeys) {
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${locale} missing key ${key}`)
      assert.deepEqual(placeholdersOf(dict[key]), placeholdersOf(en[key]), `${locale}:${key} placeholder mismatch`)
    }
  }
})
