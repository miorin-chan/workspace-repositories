# Agent Guidelines

Package-specific rules for `@miorin/workspace-repositories`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, and `packages/AGENTS.md`.

## Scope

- This package is a host-agnostic library for workspace repository discovery, `.kanon/repositories.json` persistence,
  and the shared React management dialog.
- Keep zero runtime or declaration dependency on `@deepseek-ai/*`, and keep `./core` and `./react` free
  of Node.js runtime or type imports.

## Project documentation

- `README.md` is for consumers (English) and `README.zh.md` is its Chinese version.
- [DESIGN.md](DESIGN.md) is the canonical product design entry point in Chinese.
- `CHANGELOG.md` records changes by version.

## Verification

- `pnpm run build` compiles `src/` to `dist/` and emits `.d.ts` declarations.
- `pnpm run check` runs build, TypeScript typecheck, unit and isolation tests, and `--check`.
