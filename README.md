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

## Development

```sh
pnpm install --frozen-lockfile
npm test
npm run check
```

See [DESIGN.md](DESIGN.md) for product boundaries and success criteria.
