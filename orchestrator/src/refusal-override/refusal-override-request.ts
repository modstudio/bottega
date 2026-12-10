// concern: refusal-override request
/** Validates the override flags once, at the command edge, and proves a user ruling. Knows the flag shapes and what a user ruling is; must not know which refusal site consumes the pass. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ANSWERER_KIND_OPERATOR } from '../../../shared/question-vocabulary.ts'
import { type Refusal, refusal, renderRefusal } from '../../../shared/refusal.ts'
import { questionStore } from '../question-store/question-store.ts'
import type { QuestionStore } from '../question-store/question-store-types.ts'
import {
  isPassableRefusalCode,
  type OverrideType,
  type PassableRefusalCode,
  unknownCodeRefusal,
} from './refusal-override-policy.ts'

export type OverrideFlags = { override?: string; reason?: string; ruling?: string }

/** One validated request: the code to pass, why, and the user ruling that proves it when there is one. */
export type OverrideRequest = {
  code: PassableRefusalCode
  reason: string
  type: OverrideType
  rulingId: string | null
}

/** Names the first flag combination that cannot form a request, or null when the flags are whole. */
export function overrideFlagsRefusal(flags: OverrideFlags): Refusal | null {
  if (flags.override === undefined) {
    return flags.ruling === undefined
      ? null
      : refusal(
          'refusal-override.ruling-without-override',
          'refusing --ruling without --override: a ruling proves the pass of one named refusal',
          {
            kind: 'edit',
            text: `rerun with --override <code> --reason <why> --ruling ${flags.ruling}, or drop --ruling`,
          },
        )
  }
  if (flags.reason === undefined || flags.reason.trim() === '')
    return refusal('refusal-override.reason-required', '--override needs a non-empty --reason', {
      kind: 'edit',
      text: 'rerun with --reason <why the refusal does not apply>',
    })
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

type RulingRow = {
  record_id?: unknown
  answer?: unknown
  answerer_kind?: unknown
  overturned_at?: unknown
  closed_at?: unknown
}

/** Resolves a question number or record id to the one question that proves a user override. */
async function resolveUserRuling(store: QuestionStore, ruling: string): Promise<string> {
  const items = (
    /^\d+$/.test(ruling)
      ? await store.read({ read: 'by-number', number: Number(ruling) })
      : await store.read({ read: 'by-id', ids: [ruling] })
  ).items as RulingRow[]
  const live = items.filter((row) => !(row.closed_at != null && row.answer == null))
  if (live.length === 0) throw unprovenRuling(ruling, 'no such question')
  if (live.length > 1)
    throw unprovenRuling(ruling, 'the number names questions in more than one record space')
  const row = live[0]!
  if (row.answer == null) throw unprovenRuling(ruling, 'the question has no answer yet')
  if (row.overturned_at != null) throw unprovenRuling(ruling, 'the ruling was overturned')
  if (row.answerer_kind !== ANSWERER_KIND_OPERATOR)
    throw unprovenRuling(ruling, 'the user did not answer it')
  return String(row.record_id)
}

/** Validates the flags and returns the request, or null when no override was asked for. */
export async function buildOverrideRequest(
  database: Database,
  flags: OverrideFlags,
  /** Reads the ruling; the question store of `database` unless a test supplies one. */
  store?: QuestionStore,
): Promise<OverrideRequest | null> {
  const refused = overrideFlagsRefusal(flags)
  if (refused) throw new Error(renderRefusal(refused))
  if (flags.override === undefined) return null
  const rulingId =
    flags.ruling === undefined
      ? null
      : await resolveUserRuling(store ?? questionStore(database), flags.ruling)
  return {
    code: flags.override as PassableRefusalCode,
    reason: flags.reason!.trim(),
    type: rulingId === null ? 'bypass' : 'user',
    rulingId,
  }
}
