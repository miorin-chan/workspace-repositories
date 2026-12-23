export { loadRepositoriesConfig, loadWorkspaceJson, writeWorkspaceJson } from './config.js'
export type { LoadedRepositoriesConfig, LoadedWorkspaceJson } from './config.js'
export {
  describeRepositoriesConfig,
  discoverWorkspaceRepositories,
  findEnclosingRepository,
  mapLimited,
  previewRepositoryRule,
  requireCwdTarget,
  resolveWorkspaceRepository,
  saveRepositoriesConfig,
} from './discovery.js'
export type { DiscoverRepositoriesOptions, EnclosingRepository, ResolvedRepository, SaveRepositoriesBody } from './discovery.js'
export { createNodeFileSystem, isPathWithin, sameRepoPath } from './fs.js'
export type {
  WorkspaceFileSystem,
  WorkspaceFsDirEntry,
  WorkspaceFsInfo,
  WorkspaceFsPathInfo,
  WorkspaceFsTarget,
  WorkspaceFsVersion,
  WorkspaceFsWriteIntent,
  WorkspaceFsWritePolicy,
} from './fs.js'
export { probeUnlistedHint, scanUnlistedRepositories } from './unlisted.js'
export type { ListedRepositoriesContext, ProbeUnlistedHintOptions } from './unlisted.js'
export { canonicalDirectory, inspectVcsCheckout, markersAt } from './vcs-metadata.js'
export type { CheckoutMetadata } from './vcs-metadata.js'
