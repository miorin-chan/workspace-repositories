/**
 * Locale types and formatting helpers shared by `<RepositoryConfigDialog>` and per-locale bundles.
 */

export type WorkspaceRepoLocale = 'en' | 'zh' | 'ja' | 'de' | 'es' | 'fr' | 'pt' | 'ru'

export type TranslateParams = Record<string, string | number | undefined>
export type WorkspaceRepoTranslate = (key: string, params?: TranslateParams) => string

const SUPPORTED_LOCALES = new Set<WorkspaceRepoLocale>(['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru'])

export function normalizeWorkspaceRepoLocale(locale?: string): WorkspaceRepoLocale {
  if (typeof locale === 'string' && locale !== '') {
    const base = locale.toLowerCase().split(/[-_]/u, 1)[0] as WorkspaceRepoLocale
    if (SUPPORTED_LOCALES.has(base)) return base
  }
  return 'en'
}

export function interpolate(template: string, params?: TranslateParams): string {
  if (params === undefined) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_match, key: string) => {
    const value = params[key]
    return value === undefined ? '' : String(value)
  })
}

export function formatCount(value: number, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale).format(value)
  } catch {
    return String(value)
  }
}

export function formatPlural(
  t: WorkspaceRepoTranslate,
  prefix: string,
  count: number,
  locale?: string,
): string {
  let category: Intl.LDMLPluralRule = count === 1 ? 'one' : 'other'
  try {
    category = new Intl.PluralRules(locale).select(count)
  } catch {
    // Keep simple fallback.
  }
  const formatted = formatCount(count, locale)
  const key = `${prefix}.${category}`
  const specific = t(key, { count: formatted })
  if (specific !== key) return specific
  return t(`${prefix}.other`, { count: formatted })
}

const ERROR_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'no-cwd': 'error.noCwd',
  network: 'error.network',
  timeout: 'error.timeout',
  'repository-config-invalid': 'error.repositoryConfigInvalid',
  'repository-config-conflict': 'error.repositoryConfigConflict',
  'repository-config-write-failed': 'error.repositoryConfigWriteFailed',
  'repository-path-unavailable': 'error.repositoryPathUnavailable',
})

export function formatDialogError(
  t: WorkspaceRepoTranslate,
  failure: { readonly code?: string; readonly message?: string },
): string {
  if (typeof failure.code === 'string') {
    const key = ERROR_KEYS[failure.code]
    if (key !== undefined) return t(key)
    const fallbackKey = `error.${failure.code}`
    const translated = t(fallbackKey)
    if (translated !== fallbackKey) return translated
  }
  return failure.message || t('error.internal')
}
