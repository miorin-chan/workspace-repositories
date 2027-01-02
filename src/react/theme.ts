import { withTokenPrefix } from '@miorin/workbench-ui/theme'
import rawStyles from './styles.css'

/**
 * Return the stylesheet for `<RepositoryConfigDialog>` with theme custom
 * property prefixes mapped to the host token namespace (e.g. `'--dsw'`).
 */
export function workspaceRepositoriesStyles(prefix = '--dsw'): string {
  return withTokenPrefix(rawStyles, prefix, '--ws-repo-', '--dsw-')
}
