// concern: note class hand-label service
/** Reads a blind label file and records one note_class hand-label outcome row per filled row. */

import type { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { newRecordId } from '../../shared/record-id.ts'
import { nowIso, writeTransaction } from './db.ts'
import { parseNoteClassLabelRows, validateNoteClassLabels } from './note-class-label.ts'
import { declaredNoteClassQuestion } from './note-classification-service.ts'
import { listNotes } from './note-read.ts'
import { NOTE_CLASS_ID } from './typed-question-declarations.ts'
import { insertTypedQuestionOutcomes } from './typed-question-outcome.ts'

type Dependencies = {
  listNotes: typeof listNotes
  now(): string
  recordId(): string
  write<T>(action: (database: Database) => T): T
}

const dependencies: Dependencies = {
  listNotes,
  now: nowIso,
  recordId: newRecordId,
  write: (action) => writeTransaction(action),
}

function rerunRemedy(version: number, file: string): string {
  return `fix the rows and rerun \`${PLATFORM_SLUG} note class-label --version ${version} --file ${file}\``
}

function readLabelFile(file: string, version: number): unknown {
  let source: string
  try {
    source = readFileSync(file, 'utf8')
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(
      `cannot read note_class label file ${file}: ${message}; ${rerunRemedy(version, file)}`,
    )
  }
  try {
    return JSON.parse(source)
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(
      `note_class label file ${file} is not valid JSON: ${message}; ${rerunRemedy(version, file)}`,
    )
  }
}

export async function recordNoteClassLabels(
  version: number,
  file: string,
  deps: Dependencies = dependencies,
  resolveNotes?: (labels: string[]) => Promise<Array<{ label: string; record_id: string }>>,
): Promise<{ written: number; skipped: number }> {
  const question = declaredNoteClassQuestion(version)
  const parsed = parseNoteClassLabelRows(readLabelFile(file, version))
  if (parsed.kind === 'invalid-shape')
    throw new Error(
      `note_class label file must be a JSON array of objects with string label, text and class:\n${parsed.problems.map((problem) => `- ${problem}`).join('\n')}; ${rerunRemedy(version, file)}`,
    )
  const notes = resolveNotes
    ? await resolveNotes(parsed.rows.filter((row) => row.class !== '').map((row) => row.label))
    : await deps.listNotes({})
  const noteRecordIdsByLabel = new Map(notes.map((note) => [note.label, note.record_id]))
  const validation = validateNoteClassLabels(
    parsed.rows,
    new Set(Object.keys(question.criteria)),
    noteRecordIdsByLabel,
  )
  if (validation.kind === 'invalid')
    throw new Error(
      `cannot record note_class v${version} hand labels:\n${validation.badRows.map((row) => `- ${row.label}: ${row.reason}`).join('\n')}\n${rerunRemedy(version, file)}`,
    )
  const createdAt = deps.now()
  deps.write((database) => {
    insertTypedQuestionOutcomes(
      database,
      validation.outcomes.map((outcome) => ({
        recordId: deps.recordId(),
        questionId: NOTE_CLASS_ID,
        questionVersion: version,
        subjectRef: outcome.subjectRef,
        labelChoice: outcome.labelChoice,
        label: 1,
        source: 'hand-label',
        createdAt,
      })),
    )
  })
  return { written: validation.outcomes.length, skipped: validation.skipped }
}
