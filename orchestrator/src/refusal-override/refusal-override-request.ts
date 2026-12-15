// concern: refusal-override request
/** Validates the override flags once, at the command edge, and proves a user ruling. Knows the flag shapes and what a user ruling is; must not know which refusal site consumes the pass. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type OverrideFlagName,
  REMEDY_REASON,
  renderOverrideEntry,
} from '../../../shared/override-vocabulary.ts'
import { ANSWERER_KIND_OPERATOR } from '../../../shared/question-vocabulary.ts'
import { type Refusal, refusal, renderRefusal } from '../../../shared/refusal.ts'
import { containsSecretShaped } from '../../../shared/secret-shaped.ts'
import { questionById } from '../question-store/question-store-read.ts'
import { parseQuestionIdentifier, resolveQuestionIdentifier } from '../run/question-identifier.ts'
import { rulingBindingRefusal } from './override-binding.ts'
import {
  isPassableRefusalCode,
  type PassableRefusalCode,
  unknownCodeRefusal,
} from './refusal-override-policy.ts'
import {
  isRefusalOverrideDisposition,
  type OverrideType,
  type RefusalOverrideDisposition,
  unknownDispositionRefusal,
} from './refusal-override-vocabulary.ts'

/** The entry form without a binary name, which these refusals name as the form to rerun with. */
const ENTRY_SHAPE = renderOverrideEntry({ code: '<code>' })

export type OverrideFlags = Partial<Record<OverrideFlagName, string>>

/** One validated request: the code to pass, why, how it is judged, and the user ruling that proves it when there is one. */
export type OverrideRequest = {
  code: PassableRefusalCode
  reason: string
  type: OverrideType
  /** How the pass is judged; absent means accepted. */
  disposition?: RefusalOverrideDisposition
  rulingId: string | null
}

/** Names the first flag combination that cannot form a request, or null when the flags are whole. */
export function overrideFlagsRefusal(flags: OverrideFlags): Refusal | null {
  if (flags.override === undefined) {
    if (flags.disposition !== undefined)
      return refusal(
        'refusal-override.disposition-without-override',
        'refusing --disposition without --override: the disposition judges the refusal named by --override',
        {
          kind: 'edit',
          text: `rerun with ${ENTRY_SHAPE} --disposition <how>, or drop --disposition`,
        },
      )
    if (flags.reason !== undefined)
      return refusal(
        'refusal-override.reason-without-override',
        'refusing --reason without --override: the reason belongs to the refusal named by --override',
        { kind: 'edit', text: `rerun with ${ENTRY_SHAPE}, or drop --reason` },
      )
    return flags.ruling === undefined
      ? null
      : refusal(
          'refusal-override.ruling-without-override',
          'refusing --ruling without --override: a ruling proves the pass of one named refusal',
          {
            kind: 'edit',
            text: `rerun with ${ENTRY_SHAPE} --ruling ${flags.ruling}, or drop --ruling`,
          },
        )
  }
  if (flags.reason === undefined || flags.reason.trim() === '')
    return refusal('refusal-override.reason-required', '--override needs a non-empty --reason', {
      kind: 'edit',
      text: `rerun with --reason ${REMEDY_REASON}`,
    })
  if (containsSecretShaped(flags.reason))
    return refusal(
      'refusal-override.reason-secret-shaped',
      '--reason resembles a secret, and a reason is recorded and synced',
      { kind: 'edit', text: 'rerun with a --reason that says why, without the credential' },
    )
  if (flags.disposition !== undefined && !isRefusalOverrideDisposition(flags.disposition))
    return unknownDispositionRefusal(flags.disposition)
  if (!isPassableRefusalCode(flags.override)) return unknownCodeRefusal(flags.override)
  return null
}

const unprovenRuling = (ruling: string, why: string): Error =>
  new Error(
    renderRefusal(
      refusal('refusal-override.ruling-unproven', `refusing --ruling ${ruling}: ${why}`, {
        kind: 'edit',
        text: `ask the user, record the answer with '${PLATFORM_SLUG} question answer <id> --from-operator', then rerun with --ruling naming that question`,
      }),
    ),
  )

/** Resolves a question number or record id through the identity owner to the one question that proves a user override. */
async function resolveUserRuling(
  database: Database,
  ruling: string,
  code: string,
): Promise<string> {
  let recordId: string
  try {
    parseQuestionIdentifier(ruling)
    recordId = await resolveQuestionIdentifier(database, ruling)
  } catch (error) {
    throw unprovenRuling(ruling, error instanceof Error ? error.message : String(error))
  }
  const row = await questionById(database, recordId)
  if (!row) throw unprovenRuling(ruling, 'no such question')
  if (row.answered_at == null) throw unprovenRuling(ruling, 'the question has no answer yet')
  if (row.overturned_at != null) throw unprovenRuling(ruling, 'the ruling was overturned')
  if (row.answerer_kind !== ANSWERER_KIND_OPERATOR)
    throw unprovenRuling(ruling, 'the user did not answer it')
  const bound = rulingBindingRefusal(
    ruling,
    typeof row.answer_override_code === 'string' ? row.answer_override_code : null,
    code,
  )
  if (bound) throw new Error(renderRefusal(bound))
  return recordId
}

/** Validates the flags and returns the request, or null when no override was asked for. */
export async function buildOverrideRequest(
  database: Database,
  flags: OverrideFlags,
): Promise<OverrideRequest | null> {
  const refused = overrideFlagsRefusal(flags)
  if (refused) throw new Error(renderRefusal(refused))
  if (flags.override === undefined) return null
  const rulingId =
    flags.ruling === undefined
      ? null
      : await resolveUserRuling(database, flags.ruling, flags.override)
  const type = rulingId === null ? 'bypass' : 'user'
  return {
    code: flags.override as PassableRefusalCode,
    reason: flags.reason!.trim(),
    type,
    // A user override is proven by its ruling and is never judged wrong, so it ignores the flag.
    disposition:
      type === 'user'
        ? 'accepted'
        : ((flags.disposition ?? 'accepted') as RefusalOverrideDisposition),
    rulingId,
  }
}
