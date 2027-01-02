/**
 * Eight-locale dictionary aggregator for `@miorin/workspace-repositories/react/locales`.
 * Import `@miorin/workspace-repositories/react/locales/<lang>` directly when bundling one locale.
 */

import de from './locales/de.js'
import en from './locales/en.js'
import es from './locales/es.js'
import { interpolate, normalizeWorkspaceRepoLocale } from './locales/format.js'
import type { WorkspaceRepoLocale, WorkspaceRepoTranslate } from './locales/format.js'
import fr from './locales/fr.js'
import ja from './locales/ja.js'
import pt from './locales/pt.js'
import ru from './locales/ru.js'
import zh from './locales/zh.js'

export {
  formatCount,
  formatDialogError,
  formatPlural,
  interpolate,
  normalizeWorkspaceRepoLocale,
} from './locales/format.js'
export type { TranslateParams, WorkspaceRepoLocale, WorkspaceRepoTranslate } from './locales/format.js'

export const WORKSPACE_REPO_DICTIONARIES: Readonly<Record<WorkspaceRepoLocale, Readonly<Record<string, string>>>> = Object.freeze({
  en,
  zh,
  ja,
  de,
  es,
  fr,
  pt,
  ru,
})

/** Create a translator bound to one locale with automatic English fallback. */
export function createWorkspaceRepoTranslator(locale?: string): WorkspaceRepoTranslate {
  const dict = WORKSPACE_REPO_DICTIONARIES[normalizeWorkspaceRepoLocale(locale)]
  const fallback = WORKSPACE_REPO_DICTIONARIES.en
  return (key, params) => {
    const template = dict[key] ?? fallback[key] ?? key
    return interpolate(template, params)
  }
}
