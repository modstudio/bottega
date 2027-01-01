// concern: refusal-override policy
/** Decides whether an override may pass a coded refusal. Knows the passable codes and the default and resolved Override rule of each; must not know the database, the command line or the clock. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { HOOK_REFUSALS, hasGrantForm } from '../../../shared/hook-refusals.ts'
import { renderOverrideRemedy } from '../../../shared/override-vocabulary.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import type { SettingsPermissionList } from '../../../shared/settings-permission-lists.ts'
import { overrideRule } from './override-rule.ts'
import type { OverrideType } from './refusal-override-vocabulary.ts'

/** Every refusal an override can pass. A site adopts the pass by adding its code here. */
const NON_HOOK_PASSABLE_CODES = [
  'commit.subject-shape',
  'commit.body-shape',
  'pull-request.title-shape',
  'pull-request.body-shape',
  'pull-request.triage-incomplete',
  'pull-request.class-guard-line-missing',
  'pull-request.class-guard-line-malformed',
  'pull-request.class-guard-name-missing',
  'pull-request.class-guard-before-count-mismatch',
  'pull-request.class-guard-worktree-missing',
  'pull-request.class-guard-measurement-missing',
  'pull-request.class-guard-after-count-mismatch',
  'dispatch.unbound-run',
  'session.adopt-owner-unproven',
  'session.heartbeat-unarmed',
  'workflow.floor-unmet',
  'workflow.stage-exit-unmet',
  'change.lease-held',
  'context.ruling-drop',
  'task.possible-duplicate',
  'task.title-shape',
  'task.description-shape',
  'task.document-type',
  'task.document-shape',
  'task.comment-shape',
  'note.text-shape',
  'agent.capacity-loss',
  'doc.word-limit',
  'doc.form-missing',
  'doc.oversized-inject',
  'database.runs-in-flight',
  'migration.live-rows',
  'project.incomplete-declaration',
  'release.rung-unproved',
  'release.migration-set-unreadable',
] as const

/** The passable codes whose pass is carried on the verb that raises it, never recorded ahead as a grant. */
const VERB_ONLY_PASSABLE_CODES: ReadonlySet<string> = new Set(['pull-request.triage-incomplete'])

/** Whether a pass of this code is carried on the verb that raises it rather than granted ahead. */
export function isVerbOnlyPassableCode(code: string): boolean {
  return VERB_ONLY_PASSABLE_CODES.has(code)
}

/** A hook refusal code; the registry in `shared/hook-refusals.json` is the only list of them. */
export type HookRefusalCode = `hook.${string}`

export type PassableRefusalCode = (typeof NON_HOOK_PASSABLE_CODES)[number] | HookRefusalCode

export const PASSABLE_REFUSAL_CODES: readonly PassableRefusalCode[] = [
  ...NON_HOOK_PASSABLE_CODES,
  ...HOOK_REFUSALS.map((entry) => entry.code as HookRefusalCode),
]

/** Passable production refusal codes; hook codes have their own grant-form guard. */
export function productionPassableRefusalCodes(): readonly (typeof NON_HOOK_PASSABLE_CODES)[number][] {
  return NON_HOOK_PASSABLE_CODES
}

/** The codes only the user may pass by default: each guards another session's work, runs in flight, or a hosted migration. */
const ASK_BY_DEFAULT: readonly PassableRefusalCode[] = [
  'session.adopt-owner-unproven',
  'agent.capacity-loss',
  'database.runs-in-flight',
  'migration.live-rows',
  'release.migration-set-unreadable',
]

/** The hook codes with no grant form: a hook that never passes is denied by default. */
const DENIED_HOOK_CODES: ReadonlySet<string> = new Set(
  HOOK_REFUSALS.filter((entry) => !hasGrantForm(entry)).map((entry) => entry.code),
)

/** Who may pass a code when no stored rule names it: allow for an agent, ask for the user only, deny for nobody. */
export function defaultOverrideRule(code: PassableRefusalCode): SettingsPermissionList {
  if (DENIED_HOOK_CODES.has(code)) return 'deny'
  return ASK_BY_DEFAULT.includes(code) ? 'ask' : 'allow'
}

/** The permission lists as stored, from which an Override rule is read. */
export type StoredPermissionLists = Readonly<Record<SettingsPermissionList, readonly string[]>>

/** What one read of the stored lists found: the lists, and whether the settings row could be read at all. A row that is absent is readable; one that threw or timed out is not. */
export type StoredRules = { lists: StoredPermissionLists; readable: boolean }

/**
 * Resolves who may pass `code` from the stored permission lists: an Override rule naming the code
 * wins over the default, and deny beats ask beats allow. No rule names it, so the default stands.
 */
export function resolveOverrideActors(
  code: PassableRefusalCode,
  stored: StoredPermissionLists,
): SettingsPermissionList {
  const rule = overrideRule(code)
  for (const list of ['deny', 'ask', 'allow'] as const) {
    if (stored[list].includes(rule)) return list
  }
  return defaultOverrideRule(code)
}

export function isPassableRefusalCode(code: string): code is PassableRefusalCode {
  return PASSABLE_REFUSAL_CODES.includes(code as PassableRefusalCode)
}

/** The refusal an unknown code earns, listing every valid code. */
export function unknownCodeRefusal(code: string): Refusal {
  return refusal(
    'refusal-override.unknown-code',
    `refusing --override ${code}: it is not a refusal code an override can pass; valid codes: ${PASSABLE_REFUSAL_CODES.join(', ')}`,
    { kind: 'edit', text: `rerun with --override <code> set to one of the valid codes` },
  )
}

/**
 * The remedy a passable refusal adds so an agent never has to discover the override form. Given the
 * subject the refusal names it also states the carrier form for a caller with no command line.
 * @public Each refusal site adopts it as it adopts `passRefusal`.
 */
export function overrideRemedy(
  code: PassableRefusalCode,
  subject?: { kind: string; id: string },
): { kind: 'edit'; text: string } {
  return { kind: 'edit', text: renderOverrideRemedy({ bin: PLATFORM_SLUG, code, subject }) }
}

export type PassDecision = { pass: true } | { pass: false; refusal: Refusal }

/**
 * Applies the resolved Override rule to one requested pass: the user passes on allow or ask, an
 * agent passes only on allow, and deny refuses both.
 */
export function decideRefusalPass(input: {
  code: PassableRefusalCode
  type: OverrideType
  actors: SettingsPermissionList
  /** False when the stored settings row could not be read, so an agent cannot be shown to be allowed. */
  rulesReadable?: boolean
}): PassDecision {
  if (input.actors === 'deny') {
    return {
      pass: false,
      refusal: refusal(
        'refusal-override.denied',
        `refusing an override of ${input.code}: its ${overrideRule(input.code)} rule is deny, so nobody may pass it`,
        {
          kind: 'edit',
          text: `run ${PLATFORM_SLUG} machine settings permission remove --user --list deny --rule '${overrideRule(input.code)}' when the signed-in user's stored settings hold the deny, or the same with --machine when this machine's overlay holds it; a default deny is lifted with ${PLATFORM_SLUG} machine settings permission add --user --list ask --rule '${overrideRule(input.code)}'`,
        },
      ),
    }
  }
  if (input.type === 'user') return { pass: true }
  if (input.actors === 'allow') {
    if (input.rulesReadable !== false) return { pass: true }
    return {
      pass: false,
      refusal: refusal(
        'refusal-override.rules-unreadable',
        `refusing an agent override of ${input.code}: the stored override rules could not be read, so its ${overrideRule(input.code)} rule is unknown`,
        {
          kind: 'edit',
          text: `rerun once the settings record is reachable, or have the user pass it with --ruling <question id> naming their answer`,
        },
      ),
    }
  }
  return {
    pass: false,
    refusal: refusal(
      'refusal-override.agent-refused',
      `refusing an agent override of ${input.code}: its ${overrideRule(input.code)} rule is ask, so only the user may pass it`,
      {
        kind: 'edit',
        text: `ask the user, wait for the recorded answer, then rerun with --ruling <question id> naming that question`,
      },
    ),
  }
}
