// concern: refusal-override grant
/** Prepares one pass of a passable refusal through the one override entry, for a caller that has no command line to carry it. Knows the hook registry and the entry form; must not know the command line or any hook's own text. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  HOOK_REFUSALS,
  type HookRefusal,
  hasGrantForm,
  hookGrantCommand,
} from '../../../shared/hook-refusals.ts'
import {
  REMEDY_REASON,
  renderGrantForm,
  renderOverrideEntry,
} from '../../../shared/override-vocabulary.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import { recordRequestedPass } from './refusal-override-pass.ts'
import {
  type HookRefusalCode,
  isPassableRefusalCode,
  type PassableRefusalCode,
} from './refusal-override-policy.ts'

/** A passable code whose pass is carried on the verb that raises it, never recorded ahead as a grant. */
const VERB_ONLY_CODE = 'pull-request.triage-incomplete'

export type GrantRequest = { code: string; subjectKind: string; subjectId: string }

const entryForm = (entry: HookRefusal, id: string): { kind: 'edit'; text: string } => ({
  kind: 'edit',
  text: `rerun as ${hookGrantCommand(entry, id, PLATFORM_SLUG)}; add --ruling <question id> when the user confirmed it`,
})

/** The refusal each hook code raises for a subject nobody passed; one literal site per code. */
function hookRefusal(
  code: HookRefusalCode,
  subject: string,
  remedy: ReturnType<typeof entryForm>,
): Refusal | null {
  switch (code) {
    case 'hook.delegation-blocked':
      return refusal(
        'hook.delegation-blocked',
        `refusing to grant a pass of hook.delegation-blocked on ${subject}: no override was given`,
        remedy,
      )
    case 'hook.main-checkout-guard':
      return refusal(
        'hook.main-checkout-guard',
        `refusing to grant a pass of hook.main-checkout-guard on ${subject}: no override was given`,
        remedy,
      )
    case 'hook.commit-subject-key':
      return refusal(
        'hook.commit-subject-key',
        `refusing to grant a pass of hook.commit-subject-key on ${subject}: no override was given`,
        remedy,
      )
    default:
      return null
  }
}

/** Names why a request cannot be granted, or null when it is a passable code with a subject the refusal can name. */
function grantRequestRefusal(request: GrantRequest): Refusal | null {
  if (request.code === VERB_ONLY_CODE) return notPassableRefusal(request.code, undefined, true)
  const entry = HOOK_REFUSALS.find((candidate) => candidate.code === request.code)
  if (!entry) return isPassableRefusalCode(request.code) ? null : notPassableRefusal(request.code)
  if (hasGrantForm(entry) && entry.subjectKind !== request.subjectKind)
    return refusal(
      'override.grant-subject-kind',
      `refusing to grant ${request.code} on subject kind ${request.subjectKind}: the hook refuses on ${entry.subjectKind}`,
      { kind: 'edit', text: `rerun with --subject-kind ${entry.subjectKind}` },
    )
  return null
}

function notPassableRefusal(code: string, entry?: HookRefusal, verbOnly = false): Refusal {
  const formless = entry !== undefined
  const reason = formless
    ? `refusing to grant ${code}: its hook has no grant form`
    : `refusing to grant ${code}: it is not a passable refusal`
  const remedy = formless
    ? `no grant form exists for it; ${entry.reason ?? 'the hook never waives it'}`
    : `rerun with --code set to the code the refusal printed; ${PLATFORM_SLUG} --override ${code} names every passable code when it is wrong`
  return refusal(
    'override.grant-not-hook',
    verbOnly ? `refusing to grant ${code}: the verb that raises it takes the pass itself` : reason,
    {
      kind: 'edit',
      text: verbOnly
        ? `pass it on the verb that raised it: ${renderOverrideEntry({ bin: PLATFORM_SLUG, code, reason: REMEDY_REASON, followedBy: 'pr create' })}, or the same before pr merge`
        : remedy,
    },
  )
}

/** The refusal a passable non-hook code raises for a subject nobody passed. */
function plainRefusal(request: GrantRequest): Refusal {
  const { code, subjectKind, subjectId } = request
  return refusal(
    'override.grant-no-override',
    `refusing to grant a pass of ${code} on ${subjectKind}:${subjectId}: no override was given`,
    {
      kind: 'edit',
      text: `rerun as ${renderGrantForm({ bin: PLATFORM_SLUG, code, subjectKind, subjectId })}; add --ruling <question id> when the user confirmed it`,
    },
  )
}

/** Records the pass this invocation's override asks for, or returns the refusal that carries the entry form. */
export function grantHookOverride(
  request: GrantRequest,
  database?: Database,
): { granted: true } | { granted: false; refusal: Refusal } {
  const refused = grantRequestRefusal(request)
  if (refused) return { granted: false, refusal: refused }
  const code = request.code as PassableRefusalCode
  const subject = { kind: request.subjectKind, id: request.subjectId }
  if (recordRequestedPass(code, subject, database)) return { granted: true }
  const entry = HOOK_REFUSALS.find((candidate) => candidate.code === code)
  if (!entry) return { granted: false, refusal: plainRefusal(request) }
  if (!hasGrantForm(entry)) return { granted: false, refusal: notPassableRefusal(code, entry) }
  const raised = hookRefusal(
    code as HookRefusalCode,
    `${request.subjectKind}:${request.subjectId}`,
    entryForm(entry, request.subjectId),
  )
  if (raised === null)
    throw new Error(`hook code ${code} has no refusal site in refusal-override-grant.ts`)
  return { granted: false, refusal: raised }
}
