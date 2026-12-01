// concern: note class hand-label service
/** Reads blind label files and records or returns note_class hand-label outcomes. */

import type { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { newRecordId } from '../../shared/record-id.ts'
import { db, nowIso, writeTransaction } from './db.ts'
import { parseNoteClassLabelRows, validateNoteClassLabels } from './note-class-label.ts'
import { declaredNoteClassQuestion } from './note-classification-service.ts'
import { listProjectSlimNotes } from './note-read.ts'
import { NOTE_CLASS_ID } from './typed-question-declarations.ts'

type Dependencies = {
  listNotes: typeof listProjectSlimNotes
  now(): string
  recordId(): string
  write<T>(action: (database: Database) => T): T
}

const dependencies: Dependencies = {
  listNotes: listProjectSlimNotes,
  now: nowIso,
  recordId: newRecordId,
  write: (action) => writeTransaction(action),
}

export type NoteClassHandLabel = {
  subjectRef: string
  labelChoice: string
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
): Promise<{ written: number; skipped: number }> {
  const question = declaredNoteClassQuestion(version)
  const parsed = parseNoteClassLabelRows(readLabelFile(file, version))
  if (parsed.kind === 'invalid-shape')
    throw new Error(
      `note_class label file must be a JSON array of objects with string label, text and class:\n${parsed.problems.map((problem) => `- ${problem}`).join('\n')}; ${rerunRemedy(version, file)}`,
    )
  const { notes } = await deps.listNotes({})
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
    const insert = database.query(
      `INSERT INTO typed_question_outcome
       (record_id,question_id,question_version,subject_ref,label_choice,label,source,created_at)
       VALUES (?,?,?,?,?,1,'hand-label',?)`,
    )
    for (const outcome of validation.outcomes)
      insert.run(
        deps.recordId(),
        NOTE_CLASS_ID,
        version,
        outcome.subjectRef,
        outcome.labelChoice,
        createdAt,
      )
  })
  return { written: validation.outcomes.length, skipped: validation.skipped }
}

export function readNewestNoteClassHandLabels(
  version: number,
  database: Database = db(),
): NoteClassHandLabel[] {
  declaredNoteClassQuestion(version)
  const rows = database
    .query<{ subject_ref: string; label_choice: string }, [string, number, string]>(
      `SELECT subject_ref,label_choice FROM typed_question_outcome
       WHERE question_id=? AND question_version=? AND source=? AND label_choice IS NOT NULL
       ORDER BY created_at DESC, record_id DESC`,
    )
    .all(NOTE_CLASS_ID, version, 'hand-label')
  const seen = new Set<string>()
  return rows
    .filter((row) => {
      if (seen.has(row.subject_ref)) return false
      seen.add(row.subject_ref)
      return true
    })
    .map((row) => ({ subjectRef: row.subject_ref, labelChoice: row.label_choice }))
}
