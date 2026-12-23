# AGENTS.local

Project rules for `@miorin/workspace-repositories`.
This file supplements [AGENTS.md](AGENTS.md); read that file first.
Where the two conflict, this file wins.

## Scope

- This package is a host-agnostic library for workspace repository discovery, `.dsh/repositories.json` persistence,
  and the shared React management dialog.
- Keep zero runtime or declaration dependency on `@deepseek-ai/*`, and keep `./core` and `./react` free
  of Node.js runtime or type imports.

## Project documentation

- `README.md` is for consumers (English) and `README.zh.md` is its Chinese version.
- [DESIGN.md](DESIGN.md) is the canonical product design entry point in Chinese.
- `CHANGELOG.md` records changes by version.

## Verification

- `npm run build` compiles `src/` to `dist/` and emits `.d.ts` declarations.
- `npm run check` runs build, TypeScript typecheck, unit and isolation tests, and `--check`.

## Markdown

- From `default-workspace`, run `python3 -B tools/reflow/src md <path>` to format edited Markdown.
- Keep `AGENTS.md` byte-for-byte identical to the workspace template.
