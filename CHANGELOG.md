# Changelog

## 0.1.3 — 2027-01-02

- Split React dictionaries into per-locale `./react/locales/<lang>` subpaths, move host primitive injection
  to `<WorkspaceRepositoriesProvider>` context, and minify bundled CSS with `.css.d.ts` declarations.
- Adopt `@miorin/workbench-ui` (`0.1.0`) for shared scoped primitives, modal dialog focus trapping,
  and built-in IME `Escape` protection.
- Store shared workspace repository configuration under `.kanon/repositories.json`
  without legacy `.dsh` migration fallbacks.

## 0.1.1

- Fix needless scrollbars in `<RepositoryConfigDialog>`:
  the path field no longer makes the body scroll sideways inside hosts whose input frame has padding,
  and scan results keep their full height in a short panel instead of shrinking into a sliver that scrolls a few pixels.
- Collapse the discovered-repository list in `<RepositoryConfigDialog>` when its header is closed;
  it used to stay visible.
- Keep the dialog's own button layout when the host supplies the button:
  the discovered-repository header spans the full width with its arrow at the end,
  and icon-only buttons are compact again.

## 0.1.0

- Initial extraction of shared workspace repository discovery, `.dsh/repositories.json` configuration,
  pure-FS Git/Jujutsu checkout inspection, lightweight depth-2 unlisted hints, container-grouped deep scan,
  and the shared React `<RepositoryConfigDialog>`.
