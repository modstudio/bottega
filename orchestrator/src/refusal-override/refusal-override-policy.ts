// concern: refusal-override policy
/** Decides whether an override may pass a coded refusal. Knows the passable codes and the bypass policy; must not know the database, the command line or the clock. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { grantPassCommand, PASSABLE_HOOK_REFUSALS } from '../../../shared/hook-refusals.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import type { BypassPolicy } from '../../../shared/refusal-bypass-policy.ts'
import type { OverrideType } from './refusal-override-vocabulary.ts'

/** Every refusal an override can pass. A site adopts the pass by adding its code here. */
const NON_HOOK_PASSABLE_CODES = [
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
  'task.possible-duplicate',
  'agent.capacity-loss',
  'doc.word-limit',
  'doc.form-missing',
  'doc.oversized-inject',
  'database.runs-in-flight',
  'project.incomplete-declaration',
  'release.rung-unproved',
  'release.migration-set-unreadable',
] as const

/** A hook refusal code; the registry in `shared/hook-refusals.json` is the only list of them. */
export type HookRefusalCode = `hook.${string}`

export type PassableRefusalCode = (typeof NON_HOOK_PASSABLE_CODES)[number] | HookRefusalCode

export const PASSABLE_REFUSAL_CODES: readonly PassableRefusalCode[] = [
  ...NON_HOOK_PASSABLE_CODES,
  ...PASSABLE_HOOK_REFUSALS.map((entry) => entry.code as HookRefusalCode),
]

/** The one table of declared policy; a passable code left out follows `refusal.bypass-default`. */
export const DECLARED_BYPASS_POLICY: Readonly<Partial<Record<PassableRefusalCode, BypassPolicy>>> =
  {
    'pull-request.triage-incomplete': 'bypassable',
    'pull-request.class-guard-line-missing': 'user-only',
    'pull-request.class-guard-line-malformed': 'user-only',
    'pull-request.class-guard-name-missing': 'user-only',
    'pull-request.class-guard-before-count-mismatch': 'user-only',
    'pull-request.class-guard-worktree-missing': 'user-only',
    'pull-request.class-guard-measurement-missing': 'user-only',
    'pull-request.class-guard-after-count-mismatch': 'user-only',
    'dispatch.unbound-run': 'user-only',
    'session.adopt-owner-unproven': 'user-only',
    'session.heartbeat-unarmed': 'user-only',
    'workflow.floor-unmet': 'user-only',
    'task.possible-duplicate': 'bypassable',
    'agent.capacity-loss': 'user-only',
    'doc.word-limit': 'bypassable',
    'doc.form-missing': 'bypassable',
    'doc.oversized-inject': 'bypassable',
    'database.runs-in-flight': 'user-only',
    'project.incomplete-declaration': 'bypassable',
    'release.rung-unproved': 'bypassable',
    'release.migration-set-unreadable': 'user-only',
    ...hookBypassPolicy(),
  }

/** The declared policy of each passable hook code, read from the one hook registry. */
function hookBypassPolicy(): Partial<Record<PassableRefusalCode, BypassPolicy>> {
  return Object.fromEntries(
    PASSABLE_HOOK_REFUSALS.map((entry) => [entry.code, entry.policy]),
  ) as Partial<Record<PassableRefusalCode, BypassPolicy>>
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
  const argvForm = `rerun with ${PLATFORM_SLUG} --override ${code} --reason <why the refusal does not apply> before the command; add --ruling <question id> when the user confirmed it, or --disposition <false-positive|disproportionate> when the refusal is wrong or out of proportion`
  if (!subject) return { kind: 'edit', text: argvForm }
  return {
    kind: 'edit',
    text: `${argvForm}; for a caller with no command line, run ${grantPassCommand({ bin: PLATFORM_SLUG, code, subjectKind: subject.kind, subjectId: subject.id })}, then retry the call`,
  }
}

export type PassDecision = { pass: true } | { pass: false; refusal: Refusal }

/** Applies the bypass policy to one requested pass. */
export function decideRefusalPass(input: {
  code: PassableRefusalCode
  type: OverrideType
  declared: BypassPolicy | undefined
  bypassDefault: BypassPolicy
}): PassDecision {
  if (input.type === 'user') return { pass: true }
  const policy = input.declared ?? input.bypassDefault
  if (policy === 'bypassable') return { pass: true }
  return {
    pass: false,
    refusal: refusal(
      'refusal-override.user-only',
      `refusing an agent bypass of ${input.code}: only a user override passes it`,
      {
        kind: 'edit',
        text: `ask the user, wait for the recorded answer, then rerun with --ruling <question id> naming that question`,
      },
    ),
  }
}
