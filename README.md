# @miorin/workspace-repositories

English | [中文](README.zh.md)

Host-agnostic workspace repository discovery, `.dsh/repositories.json` persistence, pure-FS unlisted scanning,
and shared React configuration dialog for Git and Jujutsu repositories.

## Subpaths

- `@miorin/workspace-repositories/core` — pure types, limits, path validation, error codes,
  and unlisted directory grouping (zero Node, DOM, or React).
- `@miorin/workspace-repositories/node` — `.dsh/repositories.json` atomic read/write,
  recursive depth-1 Git/Jujutsu discovery, pure-FS worktree detection, lightweight depth-2 hint probe,
  and container-grouped manual deep scan.
- `@miorin/workspace-repositories/react` — pluggable `<RepositoryConfigDialog>`, stylesheet helper,
  primitives adapter, and 8-locale dictionaries.

## Integrating repository settings

Use `vcs` for commands and `availableVcs` to detect when a read-only Git view is possible.
Defer automatic snapshots for each repository marked `pendingGitMigration`.

Pass the `describeRepositoriesConfig` response to the dialog, including `migration` when present.
Forward the revision and the dialog payload to `saveRepositoriesConfig`.
Only send `migrate: true` after explicit confirmation, even when `migration.gitPaths` is empty.
Reload discovery after saving.

## Development

```sh
pnpm install --frozen-lockfile
npm test
npm run check
```

See [DESIGN.md](DESIGN.md) for product boundaries and success criteria.
