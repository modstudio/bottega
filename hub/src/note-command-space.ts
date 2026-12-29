// concern: note command space
/** Resolves typed-space note references through live, targeted record reads. */
import { resolveHostedUrl } from '../../shared/hosted-url.ts'
import { formatNoteLabel } from '../../shared/note-label.ts'
import { parseReference, REFERENCE_PREFIXES } from '../../shared/reference.ts'
import {
  malformedReferenceRefusal,
  NOTE_REFERENCE_FORMS,
  uuidQualifierRefusal,
} from '../../shared/reference-refusal.ts'
import { MISSING_HOSTED_URL_REMEDY } from './hosted-write-mode.ts'
import { hostedGetNote, isMissingHostedNote } from './note-client.ts'
import { noteRowFromHosted } from './note-hosted-record.ts'
import { listProjectSlimNotes } from './note-read.ts'
import { isRegisteredNoteProject } from './note-row.ts'
import { hubCommandSpace } from './record-command-space.ts'

export type NoteCommandSpace = NonNullable<Awaited<ReturnType<typeof noteCommandSpace>>>

export function refuseOutsideNoteSpace(project: string) {
  if (!isRegisteredNoteProject(project))
    throw new Error(
      `project '${project}' takes outside notes in a space you are not a member of; retry without --space`,
    )
}

export async function noteCommandSpace() {
  const selection = await hubCommandSpace()
  if (!selection) return
  if (!resolveHostedUrl()) throw new Error(MISSING_HOSTED_URL_REMEDY)
  return {
    ...selection,
    hosted: { recordSpace: selection.spaceId, explicitRecordSpace: selection.spaceId },
  }
}

async function commandNoteById(space: NoteCommandSpace, id: string) {
  for (const recordSpace of space.memberSpaceIds) {
    const note = await hostedGetNote(id, { recordSpace }).catch((error) => {
      if (isMissingHostedNote(error)) return null
      throw error
    })
    if (!note) continue
    space.checkProject(note.project || null)
    return noteRowFromHosted(note)
  }
  throw new Error(`no note ${id}`)
}

export async function commandNoteReference(
  space: NoteCommandSpace,
  value: string,
  defaultProject: string | null,
) {
  const parsed = parseReference(value, 'note')
  if (parsed.value.kind === 'record-id') {
    if (parsed.qualifier) throw new Error(uuidQualifierRefusal())
    return commandNoteById(space, parsed.value.recordId)
  }
  const project = parsed.qualifier?.kind === 'project' ? parsed.qualifier.value : defaultProject
  const number = 'number' in parsed.value ? parsed.value.number : null
  if (
    !project ||
    number === null ||
    parsed.qualifier?.kind === 'machine' ||
    (parsed.value.kind === 'label' && parsed.value.prefix !== REFERENCE_PREFIXES.note)
  )
    throw new Error(malformedReferenceRefusal(value, NOTE_REFERENCE_FORMS))
  space.checkProject(project)
  const reference = formatNoteLabel(project, number)
  const { notes } = await listProjectSlimNotes({
    project,
    reference,
    limit: 1,
    hosted: space.hosted,
  })
  if (!notes[0]) throw new Error(`no note ${reference}`)
  return commandNoteById(space, notes[0].record_id)
}
