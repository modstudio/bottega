// concern: identity-refusal-override
/** Key classifications for the refusal-override record, local and hosted. */

import type { ManifestColumn } from './identity-inventory.ts'

const manifest = (store: 'orchestrator' | 'hosted', reason: string, columns: string[]) =>
  columns.map((column): ManifestColumn => ({ store, column, reason }))

const SUBJECT_LABEL =
  'label of the overridden subject, read as typed by its kind; nothing resolves it to a row'
const SESSION = 'identifier issued by the harness session system'

export const REFUSAL_OVERRIDE_IDENTITY = {
  values: [
    ...manifest('orchestrator', 'display snapshot of a project name', ['refusal_override.project']),
  ],
  externalIdentifiers: [
    ...manifest('orchestrator', SUBJECT_LABEL, ['refusal_override.subject_id']),
    ...manifest('hosted', SUBJECT_LABEL, ['refusal_override.subject_id']),
    ...manifest('orchestrator', SESSION, ['refusal_override.session_id']),
    ...manifest('hosted', SESSION, ['refusal_override.session_id', 'landing_override.session_id']),
  ],
  hostedLegacy: [
    ...manifest('hosted', "identifier issued by Git's patch-id system", [
      'landing_override.patch_id',
      'landing_override.zero_context_patch_id',
    ]),
  ],
  uuids: [
    ...manifest('orchestrator', 'owned or referenced UUID', [
      'refusal_override.record_id',
      'refusal_override.project_record_id',
      'refusal_override.ruling_id',
    ]),
    ...manifest('hosted', 'owned or referenced UUID', ['refusal_override.ruling_id']),
  ],
} as const
