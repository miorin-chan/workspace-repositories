import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'

import {
  AUTO_DIR_CHILDREN_MAX,
  DIRECTORY_CHECK_MAX,
  groupUnlistedRoots,
  NESTED_DIR_CHILDREN_MAX,
  parseRepositoryLimit,
  REPOSITORY_LIMIT_DEFAULT,
  validateRelPath,
  validateRepoPath,
} from '../dist/core/index.js'
import {
  createNodeFileSystem,
  describeRepositoriesConfig,
  discoverWorkspaceRepositories,
  findEnclosingRepository,
  inspectVcsCheckout,
  previewRepositoryRule,
  probeUnlistedHint,
  resolveWorkspaceRepository,
  saveRepositoriesConfig,
  scanUnlistedRepositories,
} from '../dist/node/index.js'
import { provideWorkspaceRepositoryPrimitives, workspaceRepositoriesStyles } from '../dist/react/index.js'
import { Input } from '../dist/react/primitives.js'

const fs = createNodeFileSystem()

function tempWorkspace(t: TestContext): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ws-repos-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeGitRepo(dir: string): void {
  mkdirSync(join(dir, '.git'), { recursive: true })
}

function makeJjRepo(dir: string): void {
  mkdirSync(join(dir, '.jj', 'repo'), { recursive: true })
}

function makeLinkedGitWorktree(primaryRepo: string, worktreeDir: string, name: string): void {
  const adminDir = join(primaryRepo, '.git', 'worktrees', name)
  mkdirSync(adminDir, { recursive: true })
  mkdirSync(worktreeDir, { recursive: true })
  writeFileSync(join(adminDir, 'commondir'), '../..\n')
  writeFileSync(join(adminDir, 'gitdir'), `${join(worktreeDir, '.git')}\n`)
  writeFileSync(join(worktreeDir, '.git'), `gitdir: ${adminDir}\n`)
}

function makeGitSubmodule(parentRepo: string, subDir: string, name: string): void {
  const moduleDir = join(parentRepo, '.git', 'modules', name)
  mkdirSync(moduleDir, { recursive: true })
  mkdirSync(subDir, { recursive: true })
  writeFileSync(join(subDir, '.git'), `gitdir: ${moduleDir}\n`)
}

function makeLinkedJjWorkspace(primaryRepo: string, workspaceDir: string): void {
  mkdirSync(join(workspaceDir, '.jj'), { recursive: true })
  writeFileSync(join(workspaceDir, '.jj', 'repo'), join(primaryRepo, '.jj', 'repo'))
}

test('core path validators and limit parsers pair valid inputs with rejected counterparts', () => {
  assert.equal(validateRelPath('plugins'), 'plugins')
  assert.equal(validateRelPath('plugins/dsh-iceberg'), 'plugins/dsh-iceberg')
  for (const bad of ['', '.', '..', '../a', 'a/../b', '/abs', 'a\\b', '-flag', 'a//b', 'C:foo', 'a\0b', null, 42]) {
    assert.equal(validateRelPath(bad), undefined, String(bad))
  }
  assert.equal(validateRepoPath('.'), '.')
  assert.equal(validateRepoPath('plugins/a'), 'plugins/a')
  assert.equal(validateRepoPath('..'), undefined)

  for (const good of [1, REPOSITORY_LIMIT_DEFAULT, DIRECTORY_CHECK_MAX, 'unlimited']) {
    assert.equal(parseRepositoryLimit(good), good)
  }
  for (const bad of [0, -1, DIRECTORY_CHECK_MAX + 1, 1.5, Number.NaN, '50', 'Unlimited', null, {}]) {
    assert.equal(parseRepositoryLimit(bad), undefined)
  }

  const grouped = groupUnlistedRoots([
    { path: 'plugins/a', vcs: 'git' },
    { path: 'plugins/b', vcs: 'git' },
    { path: 'packages/x', vcs: 'jujutsu' },
    { path: 'packages/y', vcs: 'git' },
    { path: 'packages/z', vcs: 'git' },
    { path: 'misc/solo', vcs: 'git' },
  ])
  assert.deepEqual(grouped.directories.map(d => [d.path, d.count]), [['packages', 3], ['plugins', 2]])
  assert.deepEqual(grouped.standalone.map(r => r.path), ['misc/solo'])
})

test('recursive depth-1 discovery chains nested repositories and stops at non-repo folders', async t => {
  const cwd = tempWorkspace(t)
  makeGitRepo(cwd)
  makeGitRepo(join(cwd, 'alpha'))
  makeJjRepo(join(cwd, 'alpha', 'nested'))
  makeGitRepo(join(cwd, 'alpha', 'nested', 'leaf'))
  // Non-repo intermediate folder must NOT be auto-traversed.
  makeGitRepo(join(cwd, 'alpha', 'src', 'hidden-deep'))
  makeGitRepo(join(cwd, 'plugins', 'p1'))

  const listing = await discoverWorkspaceRepositories(fs, cwd)
  assert.deepEqual(
    listing.repositories.map(r => r.path).sort(),
    [cwd, join(cwd, 'alpha'), join(cwd, 'alpha', 'nested'), join(cwd, 'alpha', 'nested', 'leaf')].sort(),
  )
  assert.equal(listing.repositories.find(r => r.path === join(cwd, 'alpha', 'nested'))?.vcs, 'jujutsu')

  // resolveWorkspaceRepository matches the exact same recursive depth-1 boundary.
  assert.ok(await resolveWorkspaceRepository(fs, cwd, join(cwd, 'alpha', 'nested', 'leaf')))
  assert.equal(await resolveWorkspaceRepository(fs, cwd, join(cwd, 'alpha', 'src', 'hidden-deep')), undefined)
  assert.equal(await resolveWorkspaceRepository(fs, cwd, join(cwd, 'plugins', 'p1')), undefined)
})

test('pure-FS checkout inspection distinguishes primary repos, submodules, and linked Git/JJ worktrees', async t => {
  const root = tempWorkspace(t)
  const mainGit = join(root, 'main-git')
  const wtGit = join(root, 'wt-git')
  const subGit = join(mainGit, 'sub-mod')
  const mainJj = join(root, 'main-jj')
  const wtJj = join(root, 'wt-jj')

  makeGitRepo(mainGit)
  makeLinkedGitWorktree(mainGit, wtGit, 'feat')
  makeGitSubmodule(mainGit, subGit, 'sub-mod')
  makeJjRepo(mainJj)
  makeLinkedJjWorkspace(mainJj, wtJj)

  const mainGitMeta = await inspectVcsCheckout(fs, mainGit, ['git'])
  assert.equal(mainGitMeta.linkedWorktree, false)
  assert.equal(mainGitMeta.commonDir, join(mainGit, '.git'))

  const wtGitMeta = await inspectVcsCheckout(fs, wtGit, ['git'])
  assert.equal(wtGitMeta.linkedWorktree, true)
  assert.equal(wtGitMeta.commonDir, join(mainGit, '.git'))
  assert.equal(wtGitMeta.primaryRoot, mainGit)

  const subMeta = await inspectVcsCheckout(fs, subGit, ['git'])
  assert.equal(subMeta.linkedWorktree, false)
  assert.equal(subMeta.commonDir, join(mainGit, '.git', 'modules', 'sub-mod'))

  const mainJjMeta = await inspectVcsCheckout(fs, mainJj, ['jujutsu'])
  assert.equal(mainJjMeta.linkedWorktree, false)
  assert.equal(mainJjMeta.commonDir, join(mainJj, '.jj', 'repo'))

  const wtJjMeta = await inspectVcsCheckout(fs, wtJj, ['jujutsu'])
  assert.equal(wtJjMeta.linkedWorktree, true)
  assert.equal(wtJjMeta.commonDir, join(mainJj, '.jj', 'repo'))
  assert.equal(wtJjMeta.primaryRoot, mainJj)
})

test('legacy Git preferences gate migration without changing the tool or writing on read', async t => {
  const cwd = tempWorkspace(t)
  const nested = join(cwd, 'group', 'nested')
  const git = join(cwd, 'git')
  for (const dir of [cwd, nested, git]) makeGitRepo(dir)
  for (const dir of [cwd, nested]) makeJjRepo(dir)
  mkdirSync(join(cwd, '.dsh'))
  const config = join(cwd, '.dsh', 'repositories.json')
  const rules = { scanDirectories: ['group'], repositories: ['git'], repositoryLimit: 12 }
  const legacy = JSON.stringify({ ...rules, backends: ['.', 'group/nested', 'git'].map(path => ({ path, vcs: 'git' })) })
  writeFileSync(config, legacy)
  const old = await describeRepositoriesConfig(fs, cwd)
  assert.deepEqual(old.migration, { gitPaths: ['.', 'group/nested'] })
  assert.equal((await findEnclosingRepository(fs, cwd))?.vcs, 'jujutsu')
  assert.equal((await resolveWorkspaceRepository(fs, cwd, nested))?.vcs, 'jujutsu')
  assert.equal((await previewRepositoryRule(fs, cwd, 'repository', 'group/nested')).repositories[0].vcs, 'jujutsu')
  const listing = await discoverWorkspaceRepositories(fs, cwd)
  assert.deepEqual(listing.repositories.map(r => [r.path, r.vcs, r.pendingGitMigration]), [
    [cwd, 'jujutsu', true], [git, 'git', undefined], [nested, 'jujutsu', true],
  ])
  const save = { ...rules, revision: old.revision }
  for (const migrate of [undefined, false, 'true', 1]) {
    await assert.rejects(saveRepositoriesConfig(fs, cwd, null, { ...save, migrate }), { code: 'repository-config-invalid' })
  }
  assert.equal(readFileSync(config, 'utf8'), legacy)
  const stalePayload = { ...save, migrate: true, backends: [] }
  await assert.rejects(saveRepositoriesConfig(fs, cwd, null, stalePayload), { code: 'repository-config-invalid' })
  const updated = await saveRepositoriesConfig(fs, cwd, null, { ...save, migrate: true })
  assert.equal(updated.migration, undefined)
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), rules)
  assert.ok((await discoverWorkspaceRepositories(fs, cwd)).repositories.every(r => !r.pendingGitMigration))
  await assert.rejects(saveRepositoriesConfig(fs, cwd, null, { ...save, migrate: true }), { code: 'repository-config-conflict' })
})

test('legacy fields remain strict and can be removed even without a Git override', async t => {
  const cwd = tempWorkspace(t)
  mkdirSync(join(cwd, '.dsh'))
  const file = join(cwd, '.dsh', 'repositories.json')
  const jj = { path: '.', vcs: 'jujutsu' }
  for (const backends of [null, {}, [jj, jj], [{ ...jj, path: '../escape' }], [{ ...jj, vcs: 'bad' }], [{ ...jj, x: 1 }]]) {
    writeFileSync(file, JSON.stringify({ backends }))
    assert.equal((await describeRepositoriesConfig(fs, cwd)).error, 'repository-config-invalid')
  }
  for (const backends of [[], [jj]]) {
    writeFileSync(file, JSON.stringify({ backends }))
    const old = await describeRepositoriesConfig(fs, cwd)
    assert.deepEqual(old.migration, { gitPaths: [] })
    const updated = await saveRepositoriesConfig(fs, cwd, null, {
      revision: old.revision, scanDirectories: [], repositories: [], repositoryLimit: old.repositoryLimit, migrate: true,
    })
    assert.equal(updated.migration, undefined)
  }
})

test('repositories.json save/load enforces validation, symlink containment and conflict detection', async t => {
  const scratch = tempWorkspace(t)
  const cwd = join(scratch, 'ws')
  const outside = join(scratch, 'outside')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(outside, { recursive: true })
  makeGitRepo(cwd)
  makeJjRepo(cwd)
  makeGitRepo(join(cwd, 'plugins', 'a'))
  makeJjRepo(join(cwd, 'plugins', 'b'))

  const initial = await describeRepositoriesConfig(fs, cwd)
  assert.equal(initial.revision, 'absent')
  assert.deepEqual(initial.scanDirectories, [])

  const preview = await previewRepositoryRule(fs, cwd, 'directory', 'plugins')
  assert.deepEqual(preview.repositories.map(r => r.path).sort(), ['plugins/a', 'plugins/b'])

  await assert.rejects(
    () => previewRepositoryRule(fs, cwd, 'repository', 'plugins'),
    (err: { code?: string }) => err.code === 'repository-path-unavailable',
  )
  await assert.rejects(
    () => previewRepositoryRule(fs, cwd, 'directory', '../outside'),
    (err: { code?: string }) => err.code === 'repository-path-unavailable',
  )

  const saved = await saveRepositoriesConfig(fs, cwd, 'scope-1', {
    revision: initial.revision,
    scanDirectories: ['plugins'],
    repositories: [],
    repositoryLimit: 'unlimited',
  })
  assert.notEqual(saved.revision, 'absent')
  assert.equal(saved.repositoryLimit, 'unlimited')

  // Stale revision is rejected.
  await assert.rejects(
    () => saveRepositoriesConfig(fs, cwd, 'scope-1', {
      revision: initial.revision,
      scanDirectories: [],
      repositories: [],
      repositoryLimit: REPOSITORY_LIMIT_DEFAULT,
    }),
    (err: { code?: string }) => err.code === 'repository-config-conflict',
  )

  // Unknown key in repositories.json yields invalid config error.
  writeFileSync(join(cwd, '.dsh', 'repositories.json'), JSON.stringify({ scanDirectories: [], batchScope: 'all' }))
  const invalid = await describeRepositoriesConfig(fs, cwd)
  assert.equal(invalid.error, 'repository-config-invalid')

  // Symlinked repositories.json is rejected.
  writeFileSync(join(outside, 'repositories.json'), JSON.stringify({ scanDirectories: [], repositories: [] }))
  rmSync(join(cwd, '.dsh', 'repositories.json'))
  symlinkSync(join(outside, 'repositories.json'), join(cwd, '.dsh', 'repositories.json'))
  const linked = await describeRepositoriesConfig(fs, cwd)
  assert.equal(linked.error, 'repository-path-unavailable')
})

test('probeUnlistedHint stays depth-2 lightweight and scanUnlistedRepositories groups containers while deduplicating worktrees', async t => {
  const scratch = tempWorkspace(t)
  const cwd = join(scratch, 'ws')
  const foreign = join(scratch, 'foreign')
  makeGitRepo(cwd)
  makeGitRepo(foreign)

  // Depth-2 containers
  makeGitRepo(join(cwd, 'plugins', 'p1'))
  makeGitRepo(join(cwd, 'plugins', 'p2'))
  makeJjRepo(join(cwd, 'packages', 'k1'))
  makeGitRepo(join(cwd, 'packages', 'k2'))

  // Depth-3 archived repos (must NOT trigger depth-2 hint, MUST appear in manual deep scan grouped under archive/plugins)
  makeGitRepo(join(cwd, 'archive', 'plugins', 'old1'))
  makeGitRepo(join(cwd, 'archive', 'plugins', 'old2'))

  // Build cache noise (must be ignored by both probe and deep scan)
  makeGitRepo(join(cwd, 'target', 'cached-dep'))
  makeGitRepo(join(cwd, 'node_modules', 'pkg'))

  // Linked worktrees: one of cwd itself, one of foreign repo outside cwd (both must be excluded)
  makeLinkedGitWorktree(cwd, join(cwd, 'worktrees', 'self-wt'), 'self-wt')
  makeLinkedGitWorktree(foreign, join(cwd, 'worktrees', 'foreign-wt'), 'foreign-wt')

  // Standalone deep repo
  makeJjRepo(join(cwd, 'misc', 'deep', 'solo'))
  makeGitRepo(join(cwd, 'misc', 'deep', 'solo'))

  const listedBefore = await discoverWorkspaceRepositories(fs, cwd)
  const hintBefore = await probeUnlistedHint(fs, cwd, undefined, {
    listedRoots: listedBefore.repositories.map(r => r.path),
    listedCommons: listedBefore.repositories.flatMap(r => (r.commonDir ? [r.commonDir] : [])),
  })
  assert.deepEqual(hintBefore.directories, ['packages', 'plugins'])

  const deep = await scanUnlistedRepositories(fs, cwd, {
    roots: listedBefore.repositories.map(r => r.path),
  })
  assert.equal(deep.truncated, false)
  assert.deepEqual(
    deep.directories.map(d => [d.path, d.count]),
    [['archive/plugins', 2], ['packages', 2], ['plugins', 2]],
  )
  assert.ok(deep.roots.some(r => r.path === 'misc/deep/solo' && r.vcs === 'jujutsu'))
  assert.ok(!deep.roots.some(r => r.path.includes('target') || r.path.includes('node_modules') || r.path.includes('worktrees')))

  // Once plugins & packages are configured, the depth-2 hint goes silent (archive/plugins is depth-3).
  await saveRepositoriesConfig(fs, cwd, null, {
    revision: 'absent',
    scanDirectories: ['plugins', 'packages'],
    repositories: [],
    repositoryLimit: REPOSITORY_LIMIT_DEFAULT,
  })
  const listedAfter = await discoverWorkspaceRepositories(fs, cwd)
  const hintAfter = await probeUnlistedHint(fs, cwd, undefined, {
    listedRoots: listedAfter.repositories.map(r => r.path),
    listedCommons: listedAfter.repositories.flatMap(r => (r.commonDir ? [r.commonDir] : [])),
  })
  assert.deepEqual(hintAfter.directories, [])
})

test('per-directory automatic fan-out caps short-circuit huge folders without starving siblings or explicit rules', async t => {
  const cwd = tempWorkspace(t)
  makeGitRepo(cwd)

  // At the exact AUTO_DIR_CHILDREN_MAX boundary, automatic cwd discovery succeeds cleanly.
  makeGitRepo(join(cwd, 'r0'))
  for (let i = 1; i < AUTO_DIR_CHILDREN_MAX; i += 1) mkdirSync(join(cwd, `d-${i}`), { recursive: true })
  const atLimit = await discoverWorkspaceRepositories(fs, cwd, undefined, { includeUnlistedHint: true })
  assert.equal(atLimit.truncation, null)
  assert.ok(atLimit.repositories.some(r => r.path === join(cwd, 'r0')))

  // One more child exceeds AUTO_DIR_CHILDREN_MAX: automatic cwd children are skipped with zero lstat calls,
  // while explicit repositories and scanDirectories still resolve normally.
  mkdirSync(join(cwd, 'overflow'), { recursive: true })
  makeGitRepo(join(cwd, 'explicit-group', 'sub-repo'))
  const lstatPaths: string[] = []
  const tracedFs = {
    ...fs,
    lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal) {
      lstatPaths.push(path)
      return fs.lstat(path, opts, signal)
    },
  }
  const overAuto = await discoverWorkspaceRepositories(tracedFs, cwd, undefined, { includeUnlistedHint: true })
  assert.equal(overAuto.truncation, 'directory-limit')
  assert.deepEqual(overAuto.repositories.map(r => r.path), [cwd])
  assert.deepEqual(overAuto.unlistedHint, [])
  assert.equal(lstatPaths.some(p => p.includes('/d-1/')), false, 'must not lstat children once fan-out cap trips')

  // Explicit scanDirectories bypass the small automatic cap.
  await saveRepositoriesConfig(fs, cwd, null, {
    revision: 'absent',
    scanDirectories: ['explicit-group'],
    repositories: ['r0'],
    repositoryLimit: REPOSITORY_LIMIT_DEFAULT,
  })
  const explicit = await discoverWorkspaceRepositories(fs, cwd)
  assert.equal(explicit.truncation, 'directory-limit')
  assert.deepEqual(
    explicit.repositories.map(r => r.path).sort(),
    [cwd, join(cwd, 'explicit-group', 'sub-repo'), join(cwd, 'r0')].sort(),
  )

  // Recursive depth-1 cap (NESTED_DIR_CHILDREN_MAX): a wide repo trips the cap without starving a sibling repo,
  // while a repo at the exact cap still expands its nested child repo.
  const nestedWs = tempWorkspace(t)
  const exactRepo = join(nestedWs, 'exact-repo')
  const wideRepo = join(nestedWs, 'wide-repo')
  const siblingRepo = join(nestedWs, 'sibling-repo')
  makeGitRepo(exactRepo)
  makeGitRepo(join(exactRepo, 'child-ok'))
  for (let i = 1; i < NESTED_DIR_CHILDREN_MAX; i += 1) mkdirSync(join(exactRepo, `f-${i}`), { recursive: true })

  makeGitRepo(wideRepo)
  makeGitRepo(join(wideRepo, 'child-skipped'))
  for (let i = 1; i <= NESTED_DIR_CHILDREN_MAX; i += 1) mkdirSync(join(wideRepo, `w-${i}`), { recursive: true })

  makeGitRepo(siblingRepo)
  makeGitRepo(join(siblingRepo, 'child-sibling'))

  const nestedLstats: string[] = []
  const nestedRes = await discoverWorkspaceRepositories({
    ...fs,
    lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal) {
      nestedLstats.push(path)
      return fs.lstat(path, opts, signal)
    },
  }, nestedWs)
  assert.equal(nestedRes.truncation, 'directory-limit')
  assert.deepEqual(
    nestedRes.repositories.map(r => r.path).sort(),
    [exactRepo, join(exactRepo, 'child-ok'), siblingRepo, join(siblingRepo, 'child-sibling'), wideRepo].sort(),
  )
  assert.equal(nestedLstats.some(p => p.includes('/wide-repo/w-1/')), false)

  // probeUnlistedHint skips a giant unconfigured container (> AUTO_DIR_CHILDREN_MAX) with zero child lstats
  // and still detects a normal sibling container.
  const hintWs = tempWorkspace(t)
  const giant = join(hintWs, 'aaa-giant')
  for (let i = 0; i <= AUTO_DIR_CHILDREN_MAX; i += 1) mkdirSync(join(giant, `item-${i}`), { recursive: true })
  makeGitRepo(join(hintWs, 'zzz-plugins', 'p1'))

  const hintLstats: string[] = []
  const hint = await probeUnlistedHint({
    ...fs,
    lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal) {
      hintLstats.push(path)
      return fs.lstat(path, opts, signal)
    },
  }, hintWs)
  assert.deepEqual(hint.directories, ['zzz-plugins'])
  assert.equal(hintLstats.some(p => p.includes('/aaa-giant/item-')), false)
})

test('workspaceRepositoriesStyles rewrites token prefix cleanly', () => {
  const css = workspaceRepositoriesStyles('--dsw')
  assert.ok(css.includes('--dsw-alias-bg-layer-2'))
  assert.ok(!css.includes('--ws-repo-'))
})

test('the dialog keeps its two scroll areas from showing needless scrollbars', () => {
  const css = workspaceRepositoriesStyles('--dsw')
  const declarations = (selector: string) =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].filter(([, rule]) => rule.replace(/\/\*.*?\*\//gsu, '').trim() === selector).map(([, , body]) => body).join('')
  // A content-box host input frame at full width pushes the body into sideways scrolling.
  assert.match(declarations('.ws-repo-input'), /box-sizing:\s*border-box/u)
  // A shrinkable area beside the body loses a few pixels in a short panel and scrolls by just those.
  assert.match(declarations('.ws-repo-dialog > :not(.ws-repo-body)'), /flex:\s*none/u)
})

test('dialog button classes outrank the host button, and hidden content stays hidden', () => {
  const css = workspaceRepositoriesStyles('--dsw')
  // One class ties with the host button's own class, and the host stylesheet loads later.
  assert.match(css, /\.ws-repo-dialog button\.ws-repo-disclosure \{[^}]*justify-content:\s*space-between/u)
  assert.match(css, /\.ws-repo-dialog button\.ws-repo-button-icon \{[^}]*padding-inline:\s*6px/u)
  // `.ws-repo-section ul` sets `display`, which beats the browser's own rule for `hidden`.
  assert.match(css, /\.ws-repo-dialog \[hidden\] \{\s*display:\s*none/u)
})

test('every text field carries the shared frame class, host-provided or fallback', t => {
  t.after(() => provideWorkspaceRepositoryPrimitives(null))
  const { render } = Input as unknown as { render: (props: object, ref: null) => { props: { className: string } } }
  const classes = () => render({ className: 'own' }, null).props.className.split(' ')
  provideWorkspaceRepositoryPrimitives(null)
  assert.deepEqual(classes(), ['ws-repo-input-fallback', 'ws-repo-input', 'own'])
  provideWorkspaceRepositoryPrimitives({ Input: () => null })
  assert.deepEqual(classes(), ['ws-repo-input', 'own'])
})
