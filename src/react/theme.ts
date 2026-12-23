import rawStyles from './styles.css'

/**
 * Return the stylesheet for `<RepositoryConfigDialog>` with theme custom
 * property prefixes mapped to the host token namespace (e.g. `'--dsw'`).
 */
export function workspaceRepositoriesStyles(prefix = '--dsw'): string {
  const normalized = prefix.endsWith('-') ? prefix.slice(0, -1) : prefix
  return rawStyles.replaceAll('--ws-repo-', `${normalized}-`)
}
