// concern: note classification service
/** Asks declared note_class versions and reads their current per-note answers. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { notePoint } from '../../shared/note-point.ts'
import type { ChoiceQuestion } from '../../shared/typed-question/registry.ts'
import { typedQuestionStateIdentity } from '../../shared/typed-question/state-identity.ts'
import { db } from './db.ts'
import type { NoteClassAnswer } from './note-classification-draw.ts'
import { NOTE_DUPLICATE_CONCURRENCY } from './note-duplicate-question.ts'
import { mapConcurrent } from './note-evaluation.ts'
import { listProjectSlimNotes } from './note-read.ts'
import {
  NOTE_CLASS_ID,
  NOTE_CLASS_QUESTIONS,
  NOTE_CLASS_SUBJECT_KIND,
} from './typed-question-declarations.ts'
import { askHubTypedQuestionWithReuse } from './typed-question-service.ts'

const READ_REMEDY = `run \`${PLATFORM_SLUG} record doctor\`, then retry`

type Dependencies = {
  listNotes: typeof listProjectSlimNotes
  ask: typeof askHubTypedQuestionWithReuse
  database(): Database
}

const dependencies: Dependencies = {
  listNotes: listProjectSlimNotes,
  ask: askHubTypedQuestionWithReuse,
  database: db,
}

export function declaredNoteClassQuestion(version: number): ChoiceQuestion {
  const question = NOTE_CLASS_QUESTIONS.find((candidate) => candidate.version === version)
  if (question) return question
  const declared = NOTE_CLASS_QUESTIONS.map((candidate) => candidate.version)
    .sort((left, right) => left - right)
    .map((candidate) => `v${candidate}`)
    .join(', ')
  throw new Error(`note_class v${version} is not declared; declared versions: ${declared}`)
}

export function mapNoteClassification<T, R>(
  values: readonly T[],
  operation: (value: T) => Promise<R>,
): Promise<R[]> {
  return mapConcurrent(values, NOTE_DUPLICATE_CONCURRENCY, operation)
}

export async function classifyProjectNotes(
  project: string,
  version: number,
  deps: Dependencies = dependencies,
  hosted?: Parameters<typeof listProjectSlimNotes>[0]['hosted'],
): Promise<{ asked: number; reused: number; failed: number }> {
  const question = declaredNoteClassQuestion(version)
  const { notes } = await deps.listNotes({ project, actionable: true, hosted })
  const results = await mapNoteClassification(notes, (note) =>
    deps.ask({
      question,
      subjectKind: NOTE_CLASS_SUBJECT_KIND,
      subjectRef: note.record_id,
      state: notePoint(note.text),
    }),
  )
  return results.reduce(
    (counts, result) => {
      if (!result) counts.failed++
      else if (result.reused) counts.reused++
      else counts.asked++
      return counts
    },
    { asked: 0, reused: 0, failed: 0 },
  )
}

type StoredAnswerRow = {
  subject_ref: string
  state_sha: string
  answer_json: string
}

function readStoredAnswers(database: Database, version: number): StoredAnswerRow[] {
  return database
    .query<StoredAnswerRow, [string, number, string]>(
      `SELECT subject_ref,state_sha,answer_json FROM typed_question_answer
       WHERE question_id=? AND question_version=? AND subject_kind=?
         AND answer_json IS NOT NULL AND error IS NULL
       ORDER BY created_at DESC, record_id DESC`,
    )
    .all(NOTE_CLASS_ID, version, NOTE_CLASS_SUBJECT_KIND)
}

export async function readProjectNoteClassAnswers(
  project: string,
  version: number,
  deps: Dependencies = dependencies,
  hosted?: Parameters<typeof listProjectSlimNotes>[0]['hosted'],
): Promise<NoteClassAnswer[]> {
  declaredNoteClassQuestion(version)
  try {
    const { notes } = await deps.listNotes({ project, hosted })
    const notesById = new Map(notes.map((note) => [note.record_id, note]))
    const seen = new Set<string>()
    const answers: NoteClassAnswer[] = []
    for (const row of readStoredAnswers(deps.database(), version)) {
      const note = notesById.get(row.subject_ref)
      if (
        !note ||
        seen.has(note.record_id) ||
        row.state_sha !== typedQuestionStateIdentity(notePoint(note.text))
      )
        continue
      const answer = JSON.parse(row.answer_json) as Record<string, unknown>
      if (typeof answer.choice !== 'string' || typeof answer.confidence !== 'number') continue
      seen.add(note.record_id)
      answers.push({
        record_id: note.record_id,
        label: note.label,
        text: note.text,
        version,
        choice: answer.choice,
        confidence: answer.confidence,
      })
    }
    return answers.sort((left, right) => left.label.localeCompare(right.label))
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(
      `cannot read note_class v${version} answers for project ${project}: ${message}; ${READ_REMEDY}`,
      { cause },
    )
  }
}
