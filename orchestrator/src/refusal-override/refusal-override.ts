// concern: refusal-override
/** The one writer of the override record; `refusal-override-spend.ts` writes its `spent_at` when a recorded pass is spent, and the insert carries it for a pass already used. An override path records its use through it. Knows the record's shape; must not know which verb passed the refusal. */
import type { Database } from 'bun:sqlite'
import { newRecordId } from '../../../shared/record-id.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { nowIso, writeTransaction } from '../database/db.ts'
import { enqueueRefusalOverride } from '../record/landing-outbox.ts'
import type { OverrideType, RefusalOverrideDisposition } from './refusal-override-vocabulary.ts'

/** Facts only a landing override carries; every other override leaves them null. */
export type LandingOverrideFacts = {
  project: string
  projectRecordId: string
  branch: string
  tip: string
  tree: string
  patchId: string | null
  zeroContextPatchId: string | null
  pathSet: string | null
  attribution: 'operator' | 'architect-ceiling'
  missingLenses: readonly string[]
}

export type RefusalOverrideInput = {
  code: string
  type: OverrideType
  who: string | null
  sessionId: string | null
  subjectKind: string
  subjectId: string
  reason: string
  disposition: RefusalOverrideDisposition
  /** The record id of the user ruling that proves a user override; one ruling passes one refusal. */
  rulingId?: string | null
  landing?: LandingOverrideFacts
  /** True for a pass used at the moment it is recorded; a grant leaves it false so a later caller spends it. */
  spent?: boolean
}

/** Names the first field a record cannot be written without, or null when the input is whole. */
function refusalOverrideInputRefusal(input: RefusalOverrideInput): string | null {
  if (input.reason.trim() === '') {
    return renderRefusal(
      refusal(
        'refusal-override.empty-reason',
        'refusing to record an override with an empty reason',
        {
          kind: 'edit',
          text: 'rerun the override with a non-empty reason that says why the refusal does not apply',
        },
      ),
    )
  }
  for (const [name, value] of [
    ['code', input.code],
    ['subject kind', input.subjectKind],
    ['subject id', input.subjectId],
  ] as const) {
    if (value.trim() === '') {
      return renderRefusal(
        refusal(
          'refusal-override.empty-field',
          `refusing to record an override with an empty ${name}`,
          { kind: 'edit', text: `pass the ${name} of the refusal that was overridden` },
        ),
      )
    }
  }
  return null
}

/** Refuses a ruling that already passed a refusal, so one user answer is one pass. */
function rulingSpentRefusal(database: Database, rulingId: string): string | null {
  const used = database
    .query<{ code: string }, [string]>('SELECT code FROM refusal_override WHERE ruling_id=?')
    .get(rulingId)
  if (!used) return null
  return renderRefusal(
    refusal(
      'refusal-override.ruling-spent',
      `refusing to reuse ruling ${rulingId}: it already passed ${used.code}`,
      {
        kind: 'edit',
        text: 'ask the user again, record the new answer, and rerun with --ruling naming the new question',
      },
    ),
  )
}

/** Records one passed refusal, queues it for the hosted record and returns its id. */
export function recordRefusalOverride(
  database: Database,
  input: RefusalOverrideInput,
  at: string = nowIso(),
): string {
  const refused = refusalOverrideInputRefusal(input)
  if (refused) throw new Error(refused)
  const landing = input.landing
  const recordId = newRecordId()
  // The row and its outbox entry are one unit; a caller's own transaction nests as a savepoint.
  writeTransaction(() => {
    const spent = input.rulingId ? rulingSpentRefusal(database, input.rulingId) : null
    if (spent) throw new Error(spent)
    database
      .query(
        `INSERT INTO refusal_override
         (record_id,code,type,who,session_id,subject_kind,subject_id,reason,disposition,at,project,
          project_record_id,branch,tip,tree,patch_id,zero_context_patch_id,path_set,attribution,missing_lenses,ruling_id,spent_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        recordId,
        input.code,
        input.type,
        input.who,
        input.sessionId,
        input.subjectKind,
        input.subjectId,
        input.reason.trim(),
        input.disposition,
        at,
        landing?.project ?? null,
        landing?.projectRecordId ?? null,
        landing?.branch ?? null,
        landing?.tip ?? null,
        landing?.tree ?? null,
        landing?.patchId ?? null,
        landing?.zeroContextPatchId ?? null,
        landing?.pathSet ?? null,
        landing?.attribution ?? null,
        landing ? JSON.stringify(landing.missingLenses) : null,
        input.rulingId ?? null,
        input.spent ? at : null,
      )
    enqueueRefusalOverride(database, recordId, at)
  }, database)
  return recordId
}

/** Asks whether `session` holds a recorded override of `code` for this subject, whatever its disposition; false when none was recorded. */
export function hasRefusalOverride(
  database: Database,
  query: { code: string; subjectKind: string; subjectId: string; sessionId: string },
): boolean {
  return (
    database
      .query<{ record_id: string }, [string, string, string, string]>(
        `SELECT record_id FROM refusal_override
         WHERE code=? AND subject_kind=? AND subject_id=? AND session_id=?
         LIMIT 1`,
      )
      .get(query.code, query.subjectKind, query.subjectId, query.sessionId) !== null
  )
}
