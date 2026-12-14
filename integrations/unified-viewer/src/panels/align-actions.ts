// What accepting a source-alignment finding does — the viewer's side of
// coding's lib/align/config.mjs (SOURCE_KINDS, FINDING_KINDS, ACTIONS,
// DEFAULT_ACTIONS, actionFor). Keep the lists in step with that file.

import type { AlignActions, ChangeSet, SourceEditOutcome } from '@/api/ApiClient'

export const SOURCE_KINDS = ['confluence', 'pack', 'mkdocs', 'code'] as const
export const FINDING_KINDS = ['contradiction', 'outdated', 'missing-here', 'only-here', 'code-finding'] as const
export const ACTIONS = ['edit', 'comment', 'change-request', 'pull-request', 'issue', 'draft-pr', 'none'] as const

export const DEFAULT_ACTIONS: AlignActions = {
  confluence: { default: 'comment' },
  pack: { default: 'pull-request' },
  mkdocs: { default: 'pull-request' },
  code: { default: 'issue' },
}

/** What each action does, for the config panel and the cards. */
export const ACTION_HELP: Record<string, string> = {
  edit: 'change the page text (Confluence)',
  comment: 'comment on the page with both quotes (Confluence)',
  'change-request': 'write it into a change-request file for the owner',
  'pull-request': 'open a pull request with the edit (git)',
  'draft-pr': 'open a draft pull request with the edit (git)',
  issue: 'open an issue in the repository (git)',
  none: 'record the decision only',
}

/** Actions that make sense for a source kind. */
export function actionsFor(sourceKind: string): string[] {
  return sourceKind === 'confluence'
    ? ['comment', 'edit', 'change-request', 'none']
    : ['pull-request', 'draft-pr', 'issue', 'change-request', 'none']
}

/** The KB's actions (if any) over the defaults, per source kind. */
export function withDefaults(actions: AlignActions | undefined | null): AlignActions {
  return Object.fromEntries(SOURCE_KINDS.map((k) => [k, { ...DEFAULT_ACTIONS[k], ...(actions?.[k] ?? {}) }]))
}

/**
 * The action accepting edit `i` runs now. With no settings in the KB it is the
 * action the finding was submitted with (from its align.yaml).
 */
export function actionNow(cs: ChangeSet, i: number, actions: AlignActions | null): string {
  const e = cs.sourceEdits?.[i]
  if (!e) return 'none'
  if (!actions) return e.action
  const map = actions[e.target.kind] ?? {}
  return map[cs.finding?.kind ?? ''] ?? map.default ?? 'none'
}

/** The last recorded outcome of edit `i` (-1 = the changeset as a whole). */
export function outcomeOf(cs: ChangeSet, i: number): SourceEditOutcome | null {
  return (cs.outcomes ?? []).filter((o) => o.edit === i).at(-1) ?? null
}
