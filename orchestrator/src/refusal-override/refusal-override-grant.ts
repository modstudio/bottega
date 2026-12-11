// concern: refusal-override grant
/** Prepares one pass of a hook refusal through the one override entry. Knows the hook registry and the entry form; must not know the command line or any hook's own text. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { HOOK_REFUSALS, type HookRefusal, hookGrantCommand } from '../../../shared/hook-refusals.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import { passRefusal } from './refusal-override-pass.ts'
import type { HookRefusalCode } from './refusal-override-policy.ts'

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

/** Names why a request cannot be granted, or null when it is a hook code with its registered subject kind. */
function grantRequestRefusal(request: GrantRequest): Refusal | null {
  const entry = HOOK_REFUSALS.find((candidate) => candidate.code === request.code)
  if (entry && entry.policy === 'never')
    return refusal(
      'override.grant-not-hook',
      `refusing to grant ${request.code}: it is never passed by an override`,
      { kind: 'edit', text: `no override form exists for it; ${entry.reason ?? 'it is never waived'}` },
    )
  if (!entry || entry.subjectKind === null) {
    return refusal(
      'override.grant-not-hook',
      `refusing to grant ${request.code}: it is not a passable hook refusal`,
      {
        kind: 'edit',
        text: `pass it on the verb that raised it: ${PLATFORM_SLUG} --override ${request.code} --reason <why> <that verb>`,
      },
    )
  }
  if (entry.subjectKind !== request.subjectKind)
    return refusal(
      'override.grant-subject-kind',
      `refusing to grant ${request.code} on subject kind ${request.subjectKind}: the hook refuses on ${entry.subjectKind}`,
      { kind: 'edit', text: `rerun with --subject-kind ${entry.subjectKind}` },
    )
  return null
}

/** Records the pass this invocation's override asks for, or returns the refusal that carries the entry form. */
export function grantHookOverride(
  request: GrantRequest,
  database?: Database,
): { granted: true } | { granted: false; refusal: Refusal } {
  const refused = grantRequestRefusal(request)
  if (refused) return { granted: false, refusal: refused }
  const code = request.code as HookRefusalCode
  const subject = { kind: request.subjectKind, id: request.subjectId }
  if (passRefusal(code, subject, database)) return { granted: true }
  const entry = HOOK_REFUSALS.find((candidate) => candidate.code === code)!
  const raised = hookRefusal(
    code,
    `${request.subjectKind}:${request.subjectId}`,
    entryForm(entry, request.subjectId),
  )
  if (raised === null)
    throw new Error(`hook code ${code} has no refusal site in refusal-override-grant.ts`)
  return { granted: false, refusal: raised }
}
