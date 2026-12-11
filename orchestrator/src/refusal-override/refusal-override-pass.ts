// concern: refusal-override pass
/** Holds the one override a command invocation asked for and hands it to the refusal site that earns it. Knows the ambient request and its single use; must not know which verb refuses. */
import type { Database } from 'bun:sqlite'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { BYPASS_POLICIES, type BypassPolicy } from '../../../shared/refusal-bypass-policy.ts'
import { sessionId, writableDb } from '../database/db.ts'
import { type LandingOverrideFacts, recordRefusalOverride } from './refusal-override.ts'
import {
  DECLARED_BYPASS_POLICY,
  decideRefusalPass,
  type PassableRefusalCode,
} from './refusal-override-policy.ts'
import {
  buildOverrideRequest,
  type OverrideFlags,
  type OverrideRequest,
} from './refusal-override-request.ts'
import type { OverrideType } from './refusal-override-vocabulary.ts'

/** The one thing a pass is spent on: a task, run, commit, branch or document. */
export type RefusalSubject = { kind: string; id: string }

let ambient: { request: OverrideRequest; spent: boolean } | null = null

/** Installs the validated request for this invocation; the root command calls it once. */
export function installOverrideRequest(request: OverrideRequest | null): void {
  ambient = request ? { request, spent: false } : null
}

/** Installs this invocation's request, or clears the pass when no override flag is present. */
export async function applyOverrideFlags(
  flags: OverrideFlags,
  openDatabase: () => Database,
): Promise<void> {
  const asked =
    flags.override !== undefined || flags.reason !== undefined || flags.ruling !== undefined
  installOverrideRequest(asked ? await buildOverrideRequest(openDatabase(), flags) : null)
}

/**
 * Reads the type of the override this invocation carries for `code`, or null when no request names
 * that code. Read-only: it never spends the pass, so a site can decide before it passes.
 */
export function overrideRequestType(code: PassableRefusalCode): OverrideType | null {
  return ambient && ambient.request.code === code ? ambient.request.type : null
}

/**
 * Reads the reason and ruling of the override this invocation carries for `code`, or null when no
 * request names that code. Read-only, so a warning can name what a pass rested on.
 */
export function overrideRequestFacts(
  code: PassableRefusalCode,
): { type: OverrideType; reason: string; rulingId: string | null } | null {
  if (!ambient || ambient.request.code !== code) return null
  const { type, reason, rulingId } = ambient.request
  return { type, reason, rulingId }
}

function configuredBypassDefault(): BypassPolicy {
  const value = readMachineValue('refusal.bypass-default')
  return BYPASS_POLICIES.find((policy) => policy === value) ?? 'bypassable'
}

/**
 * Asks whether the override this invocation carries passes the refusal `code` on `subject`. Returns
 * false when no override was asked for this code, so the site keeps its refusal. A pass that policy
 * or an earlier use forbids throws a refusal that says why. A passed refusal is recorded once.
 * @public Each refusal site adopts it as its own change lands.
 */
export function passRefusal(
  code: PassableRefusalCode,
  subject: RefusalSubject,
  database?: Database,
  bypassDefault?: BypassPolicy,
  landing?: LandingOverrideFacts,
): boolean {
  if (!ambient || ambient.request.code !== code) return false
  const { request } = ambient
  if (ambient.spent)
    throw new Error(
      renderRefusal(
        refusal(
          'refusal-override.pass-spent',
          `refusing a second pass of ${code} on ${subject.kind} ${subject.id}: the override of this command already passed one refusal`,
          {
            kind: 'edit',
            text: 'rerun with a new --override for the next refusal; each pass is for one subject',
          },
        ),
      ),
    )
  const declared = DECLARED_BYPASS_POLICY[code]
  const decision = decideRefusalPass({
    code,
    type: request.type,
    declared,
    bypassDefault:
      declared === undefined ? (bypassDefault ?? configuredBypassDefault()) : 'bypassable',
  })
  if (!decision.pass) throw new Error(renderRefusal(decision.refusal))
  const store = database ?? writableDb()
  const session = sessionId(store)
  recordRefusalOverride(store, {
    code,
    type: request.type,
    who: session,
    sessionId: session,
    subjectKind: subject.kind,
    subjectId: subject.id,
    reason: request.reason,
    disposition: 'accepted',
    rulingId: request.rulingId,
    landing,
  })
  ambient.spent = true
  return true
}
