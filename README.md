# @miorin/workspace-repositories

English | [中文](README.zh.md)

Host-agnostic workspace repository discovery, `.kanon/repositories.json` persistence, pure-FS unlisted scanning,
and shared React configuration dialog for Git and Jujutsu repositories.

## Subpaths

- `@miorin/workspace-repositories/core` — pure types, limits, path validation, error codes,
  and unlisted directory grouping (zero Node, DOM, or React).
- `@miorin/workspace-repositories/node` — `.kanon/repositories.json` atomic read/write,
  recursive depth-1 Git/Jujutsu discovery, pure-FS worktree detection, lightweight depth-2 hint probe,
  and container-grouped manual deep scan.
- `@miorin/workspace-repositories/react` — pluggable `<RepositoryConfigDialog>`, stylesheet helper,
  React Context primitives (`WorkspaceRepositoriesProvider`, `useWorkspaceRepositoryPrimitives`),
  and locale formatting helpers (defaults to English unless `t` is passed).
- `@miorin/workspace-repositories/react/locales` — full 8-locale dictionary aggregator
  and `createWorkspaceRepoTranslator`.
- `@miorin/workspace-repositories/react/locales/<lang>` — individual dictionary modules for `en`, `zh`,
  `ja`, `de`, `es`, `fr`, `pt`, and `ru`.

## Integrating repository settings

Use `vcs` for commands and `availableVcs` to detect when a read-only Git view is possible.
Defer automatic snapshots for each repository marked `pendingGitMigration`.

Pass the `describeRepositoriesConfig` response to the dialog, including `migration` when present.
Forward the revision and the dialog payload to `saveRepositoriesConfig`.
Only send `migrate: true` after explicit confirmation, even when `migration.gitPaths` is empty.
Reload discovery after saving.

Wrap `<RepositoryConfigDialog>` in `<WorkspaceRepositoriesProvider primitives={...}>`,
or pass the `primitives` prop directly, to inject host UI components without global mutable state.
Pass `t` (for example `createWorkspaceRepoTranslator(locale)` from `./react/locales` or a host translator backed
by `./react/locales/<lang>`) when rendering non-English copy.

## Development

```sh
pnpm install --frozen-lockfile
npm test
npm run check
```

See [DESIGN.md](DESIGN.md) for product boundaries and success criteria.
