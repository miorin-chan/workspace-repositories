export { RepositoryConfigError } from './errors.js'
export type { RepositoryConfigErrorCode } from './errors.js'
export {
  AUTO_DIR_CHILDREN_MAX,
  DIRECTORY_CHECK_MAX,
  NESTED_DIR_CHILDREN_MAX,
  parseDiscoveryTruncation,
  parseRepositoryLimit,
  REPOSITORY_CONFIG_PATH_MAX,
  REPOSITORY_LIMIT_DEFAULT,
  UNLISTED_SCAN_REPOSITORY_MAX,
} from './limits.js'
export type { DiscoveryTruncation, RepositoryLimit } from './limits.js'
export { repositoryName, validateRelPath, validateRepoPath } from './paths.js'
export { groupUnlistedRoots, VCS_MARKERS } from './protocol.js'
export type {
  BackendPreference,
  ConfigBackendEntry,
  ConfigPathEntry,
  DiscoveredWorkspaceRepository,
  PreviewRepository,
  RepositoriesConfigDescription,
  RepositoriesRules,
  RepositoryPreviewAnswer,
  RepositorySource,
  SaveRepositoriesPayload,
  UnlistedDirectoryGroup,
  UnlistedHint,
  UnlistedRoot,
  UnlistedScanResult,
  VcsBackendId,
  WorkspaceRepositoryListing,
} from './protocol.js'
