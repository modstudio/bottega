// concern: refusal-override
/** The one writer of the override record. Today only the landing triage override calls it; every other override path joins it in later slices of DEV-2798. Knows the record's shape; must not know which verb passed the refusal. */
import type { Database } from 'bun:sqlite'
import { newRecordId } from '../../../shared/record-id.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { nowIso, writeTransaction } from '../database/db.ts'
import { enqueueRefusalOverride } from '../record/landing-outbox.ts'

const REFUSAL_OVERRIDE_TYPES = ['user', 'bypass'] as const
const REFUSAL_OVERRIDE_DISPOSITIONS = ['false-positive', 'disproportionate', 'accepted'] as const
type RefusalOverrideType = (typeof REFUSAL_OVERRIDE_TYPES)[number]
type RefusalOverrideDisposition = (typeof REFUSAL_OVERRIDE_DISPOSITIONS)[number]

/** Facts only a landing override carries; every other override leaves them null. */
type LandingOverrideFacts = {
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
  type: RefusalOverrideType
  who: string | null
  sessionId: string | null
  subjectKind: string
  subjectId: string
  reason: string
  disposition: RefusalOverrideDisposition
  landing?: LandingOverrideFacts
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
    database
      .query(
        `INSERT INTO refusal_override
         (record_id,code,type,who,session_id,subject_kind,subject_id,reason,disposition,at,project,
          project_record_id,branch,tip,tree,patch_id,zero_context_patch_id,path_set,attribution,missing_lenses)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
      )
    enqueueRefusalOverride(database, recordId, at)
  }, database)
  return recordId
}
