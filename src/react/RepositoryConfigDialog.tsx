/**
 * Shared modal dialog editing `<workspace>/.dsh/repositories.json`.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent, ReactNode, SelectHTMLAttributes } from 'react'

import { DIRECTORY_CHECK_MAX, parseRepositoryLimit, REPOSITORY_CONFIG_PATH_MAX, REPOSITORY_LIMIT_DEFAULT } from '../core/limits.js'
import type { DiscoveryTruncation, RepositoryLimit } from '../core/limits.js'
import { isDirectChildOfRelDir, repositoryKey } from '../core/paths.js'
import { groupUnlistedRoots } from '../core/protocol.js'
import type {
  ConfigPathEntry,
  RepositoriesConfigDescription,
  RepositoryPreviewAnswer,
  RepositorySource,
  SaveRepositoriesPayload,
  UnlistedDirectoryGroup,
  UnlistedScanResult,
} from '../core/protocol.js'
import { createWorkspaceRepoTranslator, formatCount, formatDialogError, formatPlural } from './locales.js'
import type { WorkspaceRepoTranslate } from './locales.js'
import { Button, Input, SegmentedControl, StateDot, Tooltip } from './primitives.js'

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const LIMIT_CHOICES: readonly RepositoryLimit[] = [REPOSITORY_LIMIT_DEFAULT, 100, 200, 500, 'unlimited']
const TRUNCATION_KEYS: Readonly<Record<DiscoveryTruncation, string>> = Object.freeze({
  'repository-limit': 'repositoryConfig.repositoryLimitReached',
  'directory-limit': 'repositoryConfig.directoryLimitReached',
})

type RuleKind = 'directory' | 'repository'
type PathField = 'scanDirectories' | 'repositories'

export interface DialogApiFailure {
  readonly code?: string
  readonly message?: string
  readonly status?: number
}

export interface DialogRepositoryInfo {
  readonly path: string
  readonly name: string
  readonly availableVcs?: readonly string[]
  readonly sources?: readonly RepositorySource[]
}

export interface RepositoryConfigApi {
  getConfig(signal?: AbortSignal): Promise<RepositoriesConfigDescription>
  previewRule(path: string, kind: RuleKind, signal?: AbortSignal): Promise<RepositoryPreviewAnswer>
  scanUnlisted(signal?: AbortSignal): Promise<UnlistedScanResult>
  saveConfig(revision: string, rules: SaveRepositoriesPayload): Promise<RepositoriesConfigDescription>
}

export interface RepositoryConfigDialogProps {
  api: RepositoryConfigApi
  cwd: string | null | undefined
  repositories: readonly DialogRepositoryInfo[]
  truncation: DiscoveryTruncation | null
  /** Show per-repository Git/Jujutsu backend selector on colocated repos (default `false`). */
  showBackendChoice?: boolean
  /** Optional host-specific extra controls rendered inside the dialog body. */
  renderExtra?: (disabled: boolean) => ReactNode
  /** Whether host-managed extra controls currently hold unsaved edits. */
  extraChanged?: boolean
  onCancel: () => void
  onSaved: () => void
  locale?: string
  /** Optional translator override; defaults to the built-in 8-locale dictionary. */
  t?: WorkspaceRepoTranslate
}

interface ConfigDraft {
  scanDirectories: ConfigPathEntry[]
  repositories: ConfigPathEntry[]
  repositoryLimit: RepositoryLimit
  backends: Array<{ path: string; vcs: string }>
}

const failureOf = (error: unknown): DialogApiFailure => (typeof error === 'object' && error !== null ? error as DialogApiFailure : {})
const sameEntries = (a: readonly ConfigPathEntry[], b: readonly ConfigPathEntry[]) =>
  a.length === b.length && a.every((entry, i) => entry.path === b[i].path)
const sameBackends = (a: ReadonlyArray<{ path: string; vcs: string }>, b: ReadonlyArray<{ path: string; vcs: string }>) => {
  if (a.length !== b.length) return false
  const byPath = new Map(b.map(entry => [entry.path, entry.vcs]))
  return a.every(entry => byPath.get(entry.path) === entry.vcs)
}

const PlusIcon = () => (
  <svg className="ws-repo-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M8 3.25v9.5M3.25 8h9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
)

const RemoveIcon = () => (
  <svg className="ws-repo-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
)

const Chevron = ({ open }: { open: boolean }) => (
  <svg className="ws-repo-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ transform: open ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 120ms ease' }}>
    <path d="M4.5 6.25 8 9.75l3.5-3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

function DialogSelect({ className = '', title, children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className="ws-repo-dialog-select">
      <Tooltip label={title} side="top" delayMs={350} maxWidth={360}>
        <select className={className ? `ws-repo-dialog-input ${className}` : 'ws-repo-dialog-input'} {...props}>
          {children}
        </select>
      </Tooltip>
      <span className="ws-repo-dialog-select-caret" aria-hidden="true"><Chevron open /></span>
    </span>
  )
}

function ConfigEntries({
  title, entries, disabled, onRemove, t,
}: {
  title: string
  entries: readonly ConfigPathEntry[]
  disabled: boolean
  onRemove: (path: string) => void
  t: WorkspaceRepoTranslate
}) {
  if (entries.length === 0) return null
  return (
    <section className="ws-repo-section">
      <h4>{title}</h4>
      <ul>
        {entries.map(entry => {
          const label = t('repositoryConfig.removePath', { path: entry.path })
          return (
            <li key={entry.path}>
              <div>
                <code>{entry.path}</code>
                {!entry.available && <small className="ws-repo-unavailable">{t('repositoryConfig.unavailable')}</small>}
              </div>
              <Tooltip label={label} side="top" delayMs={250}>
                <Button variant="ghost" size="sm" className="ws-repo-button-icon" disabled={disabled} icon={<RemoveIcon />} aria-label={label} onClick={() => onRemove(entry.path)} />
              </Tooltip>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function RepositorySources({
  cwd, repositories, truncation, backends, showBackendChoice, disabled, onChange, t, locale,
}: {
  cwd: string | null | undefined
  repositories: readonly DialogRepositoryInfo[]
  truncation: DiscoveryTruncation | null
  backends: ReadonlyArray<{ path: string; vcs: string }>
  showBackendChoice: boolean
  disabled: boolean
  onChange: (path: string, vcs: string) => void
  t: WorkspaceRepoTranslate
  locale?: string
}) {
  const [expanded, setExpanded] = useState(false)
  if (repositories.length === 0) return null
  const root = cwd?.replaceAll('\\', '/').replace(/\/+$/u, '')
  const count = `${formatCount(repositories.length, locale)}${truncation === null ? '' : '+'}`
  const vcsLabels: Record<string, string> = { git: t('repositoryConfig.vcsGit'), jujutsu: t('repositoryConfig.vcsJujutsu') }
  return (
    <section className="ws-repo-section ws-repo-discovered">
      <Button variant="ghost" size="sm" className="ws-repo-disclosure" aria-expanded={expanded} aria-controls="ws-repo-sources" onClick={() => setExpanded(v => !v)}>
        <span>{t('repositoryConfig.discovered')} <span className="ws-repo-count">({count})</span></span>
        <Chevron open={expanded} />
      </Button>
      {truncation !== null && <p className="ws-repo-hint ws-repo-truncated">{t(TRUNCATION_KEYS[truncation])}</p>}
      <ul id="ws-repo-sources" hidden={!expanded}>
        {repositories.map(repository => {
          const path = repository.path.replaceAll('\\', '/')
          const relativePath = root !== undefined && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : repository.path
          const sources = repository.sources ?? [{ kind: 'default' as const }]
          const available = Array.isArray(repository.availableVcs) ? repository.availableVcs : []
          const repoKey = typeof cwd === 'string' ? repositoryKey(cwd, repository.path) : null
          const storedVcs = repoKey === null ? null : (backends.find(e => e.path === repoKey)?.vcs ?? null)
          return (
            <Tooltip key={repository.path} label={repository.path} side="top" delayMs={350} maxWidth={420}>
              <li>
                <div>
                  <code>{repository.name}</code>
                  {relativePath !== repository.name && <small>{relativePath}</small>}
                  {sources.map(source => (
                    <small key={`${source.kind}:${source.path ?? ''}`}>
                      {source.kind === 'directory' ? t('repositoryConfig.sourceDirectory', { path: source.path })
                        : source.kind === 'repository' ? t('repositoryConfig.sourceRepository', { path: source.path })
                          : t('repositoryConfig.sourceDefault')}
                    </small>
                  ))}
                </div>
                {showBackendChoice && repoKey !== null && available.length >= 2 && (
                  <label className="ws-repo-backend">
                    <span className="ws-repo-sr-only">{t('repositoryConfig.backend')}</span>
                    <DialogSelect
                      className="ws-repo-backend-select"
                      disabled={disabled}
                      value={storedVcs !== null && available.includes(storedVcs) ? storedVcs : 'auto'}
                      aria-label={t('repositoryConfig.backendLabel', { path: repoKey })}
                      onChange={event => { onChange(repoKey, event.target.value) }}
                    >
                      <option value="auto">{t('repositoryConfig.vcsAuto')}</option>
                      {available.map(id => <option key={id} value={id}>{vcsLabels[id] ?? id}</option>)}
                    </DialogSelect>
                  </label>
                )}
              </li>
            </Tooltip>
          )
        })}
      </ul>
    </section>
  )
}

/** Shared modal dialog editing `<workspace>/.dsh/repositories.json`. */
export function RepositoryConfigDialog({
  api,
  cwd,
  repositories,
  truncation,
  showBackendChoice = false,
  renderExtra,
  extraChanged = false,
  onCancel,
  onSaved,
  locale,
  t: customTranslate,
}: RepositoryConfigDialogProps) {
  const defaultT = useMemo(() => createWorkspaceRepoTranslator(locale), [locale])
  const t = customTranslate ?? defaultT

  const formRef = useRef<HTMLFormElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const pathRef = useRef<HTMLInputElement | null>(null)
  const scanButtonRef = useRef<HTMLButtonElement | null>(null)
  const scanAddAllRef = useRef<HTMLButtonElement | null>(null)
  const scanAddButtons = useRef(new Map<string, HTMLButtonElement>())
  const scanDirButtons = useRef(new Map<string, HTMLButtonElement>())
  const scanRequest = useRef<AbortController | null>(null)
  const previewRef = useRef<AbortController | null>(null)
  const savingRef = useRef(false)
  const lifetime = useRef<AbortController | null>(null)

  const [loadAttempt, setLoadAttempt] = useState(0)
  const [config, setConfig] = useState<RepositoriesConfigDescription | null>(null)
  const [draft, setDraft] = useState<ConfigDraft | null>(null)
  const [loadError, setLoadError] = useState<DialogApiFailure | null>(null)
  const [saveError, setSaveError] = useState<DialogApiFailure | null>(null)
  const [saving, setSaving] = useState(false)
  const [kind, setKind] = useState<RuleKind>('directory')
  const [path, setPath] = useState('')
  const [preview, setPreview] = useState<RepositoryPreviewAnswer | null>(null)
  const [previewError, setPreviewError] = useState<DialogApiFailure | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [addedPath, setAddedPath] = useState<string | null>(null)
  const [scanAddedPath, setScanAddedPath] = useState<string | null>(null)
  const [scan, setScan] = useState<
    { status: 'idle' | 'scanning' } | { status: 'ready'; result: UnlistedScanResult } | { status: 'error'; error: DialogApiFailure }
  >({ status: 'idle' })

  const relativePath = path.startsWith('/') ? path : path.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')

  useEffect(() => {
    const target = formRef.current?.querySelector<HTMLElement>('[data-autofocus]') ?? formRef.current?.querySelector<HTMLElement>(FOCUSABLE)
    target?.focus()
    if (target?.tagName === 'INPUT') (target as HTMLInputElement).select?.()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    api.getConfig(controller.signal).then(result => {
      if (controller.signal.aborted) return
      setConfig(result)
      setDraft({
        scanDirectories: result.scanDirectories,
        repositories: result.repositories,
        repositoryLimit: parseRepositoryLimit(result.repositoryLimit) ?? REPOSITORY_LIMIT_DEFAULT,
        backends: Array.isArray(result.backends) ? result.backends.map(({ path: p, vcs }) => ({ path: p, vcs })) : [],
      })
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(failureOf(error))
    })
    return () => {
      controller.abort()
      previewRef.current?.abort()
      scanRequest.current?.abort()
      scanRequest.current = null
    }
  }, [api, loadAttempt])

  const conflict = saveError?.code === 'repository-config-conflict'
  const configError = config?.error ? { code: config.error } : null
  const editable = draft !== null && configError === null && !conflict
  const editing = editable && !saving
  const savedLimit = parseRepositoryLimit(config?.repositoryLimit) ?? REPOSITORY_LIMIT_DEFAULT

  const changed = extraChanged || (config !== null && draft !== null && (
    !sameEntries(draft.scanDirectories, config.scanDirectories)
    || !sameEntries(draft.repositories, config.repositories)
    || draft.repositoryLimit !== savedLimit
    || !sameBackends(draft.backends, config.backends ?? [])
  ))

  const limitChoices = [...new Set([...LIMIT_CHOICES, savedLimit])]
    .sort((a, b) => (a === 'unlimited' ? 1 : b === 'unlimited' ? -1 : a - b))
  const limitLabel = (limit: RepositoryLimit) => limit === 'unlimited'
    ? t('repositoryConfig.limitUnlimited')
    : formatPlural(t, limit === REPOSITORY_LIMIT_DEFAULT ? 'repositoryConfig.limitDefault' : 'repositoryConfig.limitCount', limit, locale)

  const property: PathField = kind === 'directory' ? 'scanDirectories' : 'repositories'
  const duplicate = draft?.[property]?.some(entry => entry.path === relativePath)
  const canPreview = editing && relativePath !== '' && !duplicate && !previewing
  const ruleLimitReached = (draft?.[property].length ?? 0) >= REPOSITORY_CONFIG_PATH_MAX
  const canAdd = editing && !duplicate && !ruleLimitReached && preview !== null && (kind === 'directory' || preview.repositories.length === 1)
  const canSave = editing && changed

  const isCovered = (repoPath: string) => draft !== null && (
    draft.repositories.some(entry => entry.path === repoPath)
    || draft.scanDirectories.some(entry => isDirectChildOfRelDir(entry.path, repoPath))
  )

  const scanCapacity = REPOSITORY_CONFIG_PATH_MAX - (draft?.repositories.length ?? 0)
  const scanDirCapacity = REPOSITORY_CONFIG_PATH_MAX - (draft?.scanDirectories.length ?? 0)
  const scanMatches = scan.status === 'ready' ? scan.result.roots.filter(root => !isCovered(root.path)) : []
  const rawGroups: readonly UnlistedDirectoryGroup[] = scan.status === 'ready'
    ? (Array.isArray(scan.result.directories) ? scan.result.directories : groupUnlistedRoots(scan.result.roots).directories)
    : []
  const scanDirSuggestions = rawGroups
    .filter(group => !draft?.scanDirectories.some(entry => entry.path === group.path))
    .map(group => {
      const remaining = group.roots.filter(root => !isCovered(root.path))
      return { ...group, count: remaining.length, roots: remaining }
    })
    .filter(group => group.count > 0)

  const firstScanDir = scanDirSuggestions[0]?.path
  const firstScanPath = scanMatches[0]?.path
  const canAddAllScanned = editing && scanMatches.length > 1 && scanMatches.length <= scanCapacity

  useEffect(() => {
    const button = scanButtonRef.current
    if (button === null || button.ownerDocument.activeElement !== button || !editing) return
    if (firstScanDir !== undefined && scanDirCapacity >= 1) {
      scanDirButtons.current.get(firstScanDir)?.focus()
      return
    }
    if (scanCapacity >= 1 && firstScanPath !== undefined) {
      (canAddAllScanned ? scanAddAllRef.current : scanAddButtons.current.get(firstScanPath))?.focus()
    }
  }, [scan, editing, scanCapacity, scanDirCapacity, firstScanDir, firstScanPath, canAddAllScanned])

  const findUnlisted = async () => {
    if (!editing || scanRequest.current !== null) return
    const controller = new AbortController()
    scanRequest.current = controller
    setScanAddedPath(null)
    setScan({ status: 'scanning' })
    try {
      const result = await api.scanUnlisted(controller.signal)
      if (!controller.signal.aborted) setScan({ status: 'ready', result })
    } catch (error) {
      if (!controller.signal.aborted) setScan({ status: 'error', error: failureOf(error) })
    } finally {
      if (scanRequest.current === controller) scanRequest.current = null
    }
  }

  const focusNextScanButton = (items: ReadonlyArray<{ path: string }>, currentPath: string | undefined, capacity: number, buttons: Map<string, HTMLButtonElement>) => {
    const index = items.findIndex(item => item.path === currentPath)
    const next = index === -1 || capacity === 1 ? undefined : items[index + 1] ?? items[index - 1]
    ;((next === undefined ? undefined : buttons.get(next.path)) ?? scanButtonRef.current)?.focus()
  }

  const addScannedDirectory = (dirPath: string) => {
    if (!editing || scanDirCapacity < 1) return
    setDraft(prev => prev === null || prev.scanDirectories.some(e => e.path === dirPath) || prev.scanDirectories.length >= REPOSITORY_CONFIG_PATH_MAX
      ? prev
      : { ...prev, scanDirectories: [...prev.scanDirectories, { path: dirPath, available: true }] })
    setScanAddedPath(dirPath)
    focusNextScanButton(scanDirSuggestions, dirPath, scanDirCapacity, scanDirButtons.current)
  }

  const addScanned = (paths: readonly string[]) => {
    if (!editing || paths.length > scanCapacity) return
    setDraft(prev => {
      if (prev === null) return prev
      const entries = paths.filter(item => !prev.repositories.some(e => e.path === item))
      if (entries.length + prev.repositories.length > REPOSITORY_CONFIG_PATH_MAX) return prev
      return { ...prev, repositories: [...prev.repositories, ...entries.map(item => ({ path: item, available: true }))] }
    })
    const one = paths.length === 1 ? paths[0] : undefined
    setScanAddedPath(one ?? null)
    focusNextScanButton(scanMatches, one, scanCapacity, scanAddButtons.current)
  }

  const clearPreview = () => {
    previewRef.current?.abort()
    previewRef.current = null
    setPreview(null)
    setPreviewError(null)
    setPreviewing(false)
  }

  const reload = () => {
    headingRef.current?.focus()
    clearPreview()
    setPath('')
    setAddedPath(null)
    setConfig(null)
    setDraft(null)
    setLoadError(null)
    setSaveError(null)
    setScanAddedPath(null)
    setScan({ status: 'idle' })
    setLoadAttempt(v => v + 1)
  }

  const checkPath = async () => {
    if (!canPreview) return
    setAddedPath(null)
    clearPreview()
    const controller = new AbortController()
    previewRef.current = controller
    setPreviewing(true)
    try {
      const result = await api.previewRule(relativePath, kind, controller.signal)
      if (!controller.signal.aborted) setPreview(result)
    } catch (error) {
      if (!controller.signal.aborted) setPreviewError(failureOf(error))
    } finally {
      if (previewRef.current === controller) {
        previewRef.current = null
        setPreviewing(false)
      }
    }
  }

  const add = () => {
    if (!canAdd) return
    setDraft(prev => (prev === null ? prev : { ...prev, [property]: [...prev[property], { path: relativePath, available: true }] }))
    clearPreview()
    setAddedPath(relativePath)
    setPath('')
    pathRef.current?.focus()
  }

  const remove = (field: PathField, removedPath: string) => {
    if (addedPath === removedPath) setAddedPath(null)
    if (scanAddedPath === removedPath) setScanAddedPath(null)
    setDraft(prev => (prev === null ? prev : { ...prev, [field]: prev[field].filter(entry => entry.path !== removedPath) }))
    pathRef.current?.focus()
  }

  const setLimit = (value: string) => {
    const limit = parseRepositoryLimit(value === 'unlimited' ? value : Number(value))
    if (limit !== undefined) setDraft(prev => (prev === null ? prev : { ...prev, repositoryLimit: limit }))
  }

  const setBackend = (backendPath: string, vcs: string) => {
    setDraft(prev => prev === null ? prev : {
      ...prev,
      backends: vcs === 'auto'
        ? prev.backends.filter(e => e.path !== backendPath)
        : prev.backends.some(e => e.path === backendPath)
          ? prev.backends.map(e => (e.path === backendPath ? { path: backendPath, vcs } : e))
          : [...prev.backends, { path: backendPath, vcs }],
    })
  }

  const save = async () => {
    if (!canSave || savingRef.current || config === null || draft === null || lifetime.current === null) return
    const controller = lifetime.current
    savingRef.current = true
    headingRef.current?.focus()
    setAddedPath(null)
    clearPreview()
    setSaving(true)
    setSaveError(null)
    try {
      const result = await api.saveConfig(config.revision, {
        scanDirectories: draft.scanDirectories.map(entry => entry.path),
        repositories: draft.repositories.map(entry => entry.path),
        repositoryLimit: draft.repositoryLimit,
        backends: draft.backends.map(({ path: p, vcs }) => ({ path: p, vcs })),
      })
      if (controller.signal.aborted) return
      if (result.error) { setSaveError({ code: result.error }); return }
      onSaved()
    } catch (error) {
      if (!controller.signal.aborted) setSaveError(failureOf(error))
    } finally {
      savingRef.current = false
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  const onLayerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (!saving) onCancel()
      return
    }
    if (event.key !== 'Tab') return
    const items = Array.from(formRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])
    if (items.length === 0) return
    const index = items.findIndex(item => item === document.activeElement)
    if (event.shiftKey && index <= 0) {
      event.preventDefault()
      items[items.length - 1]?.focus()
    } else if (!event.shiftKey && (index < 0 || index === items.length - 1)) {
      event.preventDefault()
      items[0]?.focus()
    }
  }

  const bindButton = (map: Map<string, HTMLButtonElement>, key: string) => (button: HTMLButtonElement | null) => {
    if (button === null) map.delete(key)
    else map.set(key, button)
  }

  return (
    <div
      className="ws-repo-dialog-layer"
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => { if (event.target === event.currentTarget && !saving) onCancel() }}
      onKeyDown={onLayerKeyDown}
    >
      <form
        ref={formRef}
        className="ws-repo-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ws-repo-config-title"
        onSubmit={event => { event.preventDefault(); if (!saving) void save() }}
      >
        <h3 ref={headingRef} className="ws-repo-dialog-title" id="ws-repo-config-title" tabIndex={-1} data-autofocus="">
          {t('repositoryConfig.manage')}
        </h3>

        {cwd ? (
          <Tooltip label={cwd} side="top" delayMs={350} onlyWhenClipped maxWidth={420}>
            <p className="ws-repo-dialog-text ws-repo-scope">
              <span>{t('repositoryConfig.scopeLabel')}</span>
              <span className="ws-repo-scope-path"><bdi>{cwd}</bdi></span>
            </p>
          </Tooltip>
        ) : null}

        <div className="ws-repo-body">
          {config === null && loadError === null && (
            <p className="ws-repo-dialog-busy" role="status"><StateDot state="ongoing" size={12} />{t('repositoryConfig.loading')}</p>
          )}

          {draft !== null && configError === null && (
            <>
              {draft.scanDirectories.length === 0 && draft.repositories.length === 0 && (
                <p className="ws-repo-empty">{t('repositoryConfig.none')}</p>
              )}
              <ConfigEntries title={t('repositoryConfig.directories')} entries={draft.scanDirectories} disabled={!editing} onRemove={p => remove('scanDirectories', p)} t={t} />
              <ConfigEntries title={t('repositoryConfig.repositories')} entries={draft.repositories} disabled={!editing} onRemove={p => remove('repositories', p)} t={t} />
            </>
          )}

          {editable && (
            <section className="ws-repo-editor">
              <span className="ws-repo-dialog-label">{t('repositoryConfig.addRule')}</span>
              <SegmentedControl
                id="ws-repo-config-kind"
                className="ws-repo-kind-switch"
                value={kind}
                label={t('repositoryConfig.addRule')}
                disabled={!editing}
                options={[{ value: 'directory', label: t('repositoryConfig.directory') }, { value: 'repository', label: t('repositoryConfig.repository') }]}
                onChange={next => { clearPreview(); setAddedPath(null); setKind(next) }}
              />
              <label className="ws-repo-dialog-label" htmlFor="ws-repo-config-path">{t('repositoryConfig.path')}</label>
              <Input
                ref={pathRef}
                id="ws-repo-config-path"
                className="ws-repo-path-input"
                type="text"
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                disabled={!editing}
                value={path}
                aria-describedby={kind === 'directory' ? 'ws-repo-config-hint' : undefined}
                onChange={event => { clearPreview(); setAddedPath(null); setPath(event.target.value) }}
                onKeyDown={event => {
                  if (event.key !== 'Enter' || event.nativeEvent?.isComposing || (event as unknown as { isComposing?: boolean }).isComposing) return
                  event.preventDefault()
                  void checkPath()
                }}
              />
              {kind === 'directory' && <p id="ws-repo-config-hint" className="ws-repo-hint">{t('repositoryConfig.directoryHint')}</p>}
              <div role="status" className="ws-repo-feedback">
                {previewing && <><StateDot state="ongoing" size={12} />{t('repositoryConfig.previewing')}</>}
                {preview !== null && (preview.repositories.length === 0 ? t('repositoryConfig.noMatches') : <>{t('repositoryConfig.previewResult')} ({preview.repositories.length})</>)}
                {preview?.truncated && <> {t('repositoryConfig.previewTruncated')}</>}
                {addedPath !== null && t('repositoryConfig.addedDraft', { path: addedPath })}
              </div>
              <div className="ws-repo-dialog-actions ws-repo-add-actions">
                <Button variant="outline" size="sm" aria-disabled={!canPreview} onClick={() => { void checkPath() }}>{t('repositoryConfig.preview')}</Button>
                <Tooltip label={t('repositoryConfig.add')} side="top" delayMs={250}>
                  <Button variant="outline" size="sm" className="ws-repo-button-icon" disabled={!canAdd} icon={<PlusIcon />} aria-label={t('repositoryConfig.add')} onClick={add} />
                </Tooltip>
              </div>
              {ruleLimitReached && <p className="ws-repo-dialog-text">{t('repositoryConfig.ruleLimit', { limit: REPOSITORY_CONFIG_PATH_MAX })}</p>}
              {duplicate && <p className="ws-repo-dialog-text">{t('repositoryConfig.duplicate')}</p>}
              {previewError !== null && <p className="ws-repo-dialog-error" role="alert">{formatDialogError(t, previewError)}</p>}
              {preview?.repositories.length ? (
                <section className="ws-repo-section ws-repo-preview">
                  <ul tabIndex={0} aria-label={t('repositoryConfig.previewResult')}>
                    {preview.repositories.map(entry => <li key={entry.path}><code>{entry.path}</code></li>)}
                  </ul>
                </section>
              ) : null}
            </section>
          )}

          {draft !== null && configError === null && (
            <>
              <section className="ws-repo-section ws-repo-limit">
                <label className="ws-repo-dialog-label" htmlFor="ws-repo-config-limit">{t('repositoryConfig.limit')}</label>
                <DialogSelect
                  id="ws-repo-config-limit"
                  disabled={!editing}
                  value={String(draft.repositoryLimit)}
                  aria-describedby="ws-repo-config-limit-hint"
                  onChange={event => { setLimit(event.target.value) }}
                >
                  {limitChoices.map(limit => <option key={limit} value={String(limit)}>{limitLabel(limit)}</option>)}
                </DialogSelect>
                <p id="ws-repo-config-limit-hint" className="ws-repo-hint">
                  {draft.repositoryLimit === 'unlimited'
                    ? t('repositoryConfig.limitUnlimitedHint', { limit: formatCount(DIRECTORY_CHECK_MAX, locale) })
                    : t('repositoryConfig.limitHint')}
                </p>
              </section>
              {renderExtra?.(!editing)}
            </>
          )}

          <RepositorySources
            cwd={cwd}
            repositories={repositories}
            truncation={truncation}
            backends={draft?.backends ?? []}
            showBackendChoice={showBackendChoice}
            disabled={!editing}
            onChange={setBackend}
            t={t}
            locale={locale}
          />
        </div>

        {editable && (
          <section id="ws-repo-scan-results" className="ws-repo-section ws-repo-scan-results" data-idle={scan.status === 'idle' || undefined}>
            {scanMatches.length > 1 && (
              <div className="ws-repo-dialog-actions ws-repo-add-actions ws-repo-scan-actions">
                <Button ref={scanAddAllRef} variant="outline" size="sm" disabled={!canAddAllScanned} onClick={() => addScanned(scanMatches.map(r => r.path))}>
                  {t('repositoryConfig.addScannedAll')}
                </Button>
              </div>
            )}
            <div role="status" className="ws-repo-feedback">
              {scan.status === 'scanning' && <><StateDot state="ongoing" size={12} />{t('repositoryConfig.scanningUnlisted')}</>}
              {scan.status === 'ready' && (
                <>
                  {scan.result.roots.length === 0 ? t('repositoryConfig.noUnlisted')
                    : scanMatches.length === 0 ? t('repositoryConfig.unlistedInDraft')
                      : `${t('repositoryConfig.unlistedFound')} (${scanMatches.length})`}
                  {scanAddedPath !== null && <> {t('repositoryConfig.addedDraft', { path: scanAddedPath })}</>}
                  {scanMatches.length > scanCapacity && <> {t('repositoryConfig.scanCapacity', { available: scanCapacity })}</>}
                  {scanDirSuggestions.length > 0 && scanDirCapacity < 1 && <> {t('repositoryConfig.scanDirectoryCapacity', { available: scanDirCapacity })}</>}
                  {scan.result.truncated && <> {t('repositoryConfig.scanTruncated')}</>}
                </>
              )}
            </div>
            {scan.status === 'error' && <p className="ws-repo-dialog-error" role="alert">{formatDialogError(t, scan.error)}</p>}

            {scanDirSuggestions.length > 0 && (
              <>
                <p className="ws-repo-scan-group-head">{t('repositoryConfig.unlistedDirectoriesFound')}</p>
                <ul aria-label={t('repositoryConfig.unlistedDirectoriesFound')}>
                  {scanDirSuggestions.map(group => {
                    const label = t('repositoryConfig.addScannedDirectory', { path: group.path })
                    return (
                      <li key={group.path} data-ws-repo-scan-dir={group.path}>
                        <div>
                          <code>{group.path}</code>
                          <small>{formatPlural(t, 'repositoryConfig.limitCount', group.count, locale)}</small>
                        </div>
                        <Tooltip label={label} side="top" delayMs={250}>
                          <Button variant="ghost" size="sm" className="ws-repo-button-icon" disabled={!editing || scanDirCapacity < 1} icon={<PlusIcon />} ref={bindButton(scanDirButtons.current, group.path)} aria-label={label} onClick={() => addScannedDirectory(group.path)} />
                        </Tooltip>
                      </li>
                    )
                  })}
                </ul>
              </>
            )}

            {scanMatches.length > 0 && (
              <ul aria-label={t('repositoryConfig.unlistedFound')}>
                {scanMatches.map(root => {
                  const label = t('repositoryConfig.addScannedPath', { path: root.path })
                  return (
                    <li key={root.path}>
                      <code>{root.path}</code>
                      <Tooltip label={label} side="top" delayMs={250}>
                        <Button variant="ghost" size="sm" className="ws-repo-button-icon" disabled={!editing || scanCapacity < 1} icon={<PlusIcon />} ref={bindButton(scanAddButtons.current, root.path)} aria-label={label} onClick={() => addScanned([root.path])} />
                      </Tooltip>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        )}

        {saving && <p className="ws-repo-dialog-busy" role="status"><StateDot state="ongoing" size={12} />{t('repositoryConfig.saving')}</p>}
        {(loadError ?? configError ?? saveError) && (
          <p className="ws-repo-dialog-error" role="alert">{formatDialogError(t, loadError ?? configError ?? saveError ?? {})}</p>
        )}

        <div className="ws-repo-dialog-actions ws-repo-footer">
          {editable && (
            <Button ref={scanButtonRef} variant="outline" size="sm" className="ws-repo-scan" aria-controls="ws-repo-scan-results" aria-disabled={!editing || scan.status === 'scanning'} onClick={() => { void findUnlisted() }}>
              {t('repositoryConfig.scanUnlisted')}
            </Button>
          )}
          {(conflict || configError || loadError) && (
            <Button variant="outline" size="sm" onClick={reload}>
              {conflict ? t('repositoryConfig.discardReload') : t('error.retry')}
            </Button>
          )}
          <Button variant="outline" size="sm" aria-disabled={saving} onClick={() => { if (!saving) onCancel() }}>{t('branch.cancel')}</Button>
          <Button type="submit" variant="primary" size="sm" className="ws-repo-save" disabled={!canSave}>{t('repositoryConfig.save')}</Button>
        </div>
      </form>
    </div>
  )
}
