// concern: note class backtest
/** Reads newest hand labels and replays candidate and incumbent note_class versions. */

import type { Database } from 'bun:sqlite'
import { notePoint } from '../../shared/note-point.ts'
import { db } from './db.ts'
import {
  fitAndGateNoteClass,
  type NoteClassBacktestAnswer,
  type NoteClassBacktestRow,
  noteClassUnbiasedShare,
} from './note-class-backtest-fit.ts'
import { declaredNoteClassQuestion } from './note-classification-service.ts'
import { listNotes } from './note-read.ts'
import {
  NOTE_CLASS_ID,
  NOTE_CLASS_SUBJECT_KIND,
  noteClassCodes,
} from './typed-question-declarations.ts'
import {
  askHubTypedQuestionWithReuse,
  typedQuestionCredentialAvailability,
} from './typed-question-service.ts'

type HandLabel = { subjectRef: string; label: string }

export function readNewestNoteClassHandLabels(database: Database, version: number): HandLabel[] {
  const rows = database
    .query<
      {
        subject_ref: string
        label_choice: string | null
        created_at: string
        record_id: string
      },
      [string, number]
    >(
      `SELECT subject_ref,label_choice,created_at,record_id FROM typed_question_outcome
       WHERE question_id=? AND question_version=? AND source='hand-label'
       ORDER BY subject_ref,created_at DESC,record_id DESC`,
    )
    .all(NOTE_CLASS_ID, version)
  const seen = new Set<string>()
  return rows.flatMap((row) => {
    if (seen.has(row.subject_ref) || !row.label_choice) return []
    seen.add(row.subject_ref)
    return [{ subjectRef: row.subject_ref, label: row.label_choice }]
  })
}

type Dependencies = {
  database(): Database
  listNotes: typeof listNotes
  ask: typeof askHubTypedQuestionWithReuse
  credential(): ReturnType<typeof typedQuestionCredentialAvailability>
}

const dependencies: Dependencies = {
  database: db,
  listNotes,
  ask: askHubTypedQuestionWithReuse,
  credential: () => typedQuestionCredentialAvailability('note_class backtest cannot run'),
}

const answerValue = (
  result: Awaited<ReturnType<typeof askHubTypedQuestionWithReuse>>,
): NoteClassBacktestAnswer => {
  const answer = result?.answer
  return answer && 'choice' in answer
    ? { choice: answer.choice, confidence: answer.confidence }
    : null
}

export async function noteClassBacktest(
  options: {
    project: string
    version: number
    against: number
    seed: string
    include: readonly string[]
  },
  deps: Dependencies = dependencies,
) {
  const candidate = declaredNoteClassQuestion(options.version)
  const incumbent = declaredNoteClassQuestion(options.against)
  const credential = await deps.credential()
  if (!credential.available) throw new Error(credential.reason)
  const labels = readNewestNoteClassHandLabels(deps.database(), options.version)
  const notes = await deps.listNotes({ project: options.project })
  const actionableNotes = (
    await deps.listNotes({
      project: options.project,
      actionable: true,
    })
  ).length
  const notesById = new Map(notes.map((note) => [note.record_id, note]))
  const resolvedRows: NoteClassBacktestRow[] = []
  for (const label of labels) {
    const note = notesById.get(label.subjectRef)
    if (!note) continue
    const [candidateResult, incumbentResult] = await Promise.all([
      deps.ask({
        question: candidate,
        subjectKind: NOTE_CLASS_SUBJECT_KIND,
        subjectRef: note.record_id,
        state: notePoint(note.text),
      }),
      deps.ask({
        question: incumbent,
        subjectKind: NOTE_CLASS_SUBJECT_KIND,
        subjectRef: note.record_id,
        state: notePoint(note.text),
      }),
    ])
    resolvedRows.push({
      recordId: note.record_id,
      label: label.label,
      candidate: answerValue(candidateResult),
      incumbent: answerValue(incumbentResult),
    })
  }
  const rows = resolvedRows.filter(({ candidate, incumbent }) => candidate && incumbent)
  const report = fitAndGateNoteClass({
    rows,
    seed: options.seed,
    candidateClasses: noteClassCodes(candidate.criteria),
    incumbentClasses: noteClassCodes(incumbent.criteria),
  })
  const labelByNote = new Map(labels.map((label) => [label.subjectRef, label.label]))
  const notesByLabel = new Map(notes.map((note) => [note.label, note]))
  const included = [...new Set(options.include)]
  const includedLabels = included.flatMap((label) => {
    const note = notesByLabel.get(label)
    const handLabel = note ? labelByNote.get(note.record_id) : undefined
    return handLabel === undefined ? [] : [handLabel]
  })
  return {
    question: 'note_class' as const,
    version: options.version,
    against: options.against,
    labels: resolvedRows.length,
    unresolvedLabels: labels.length - resolvedRows.length,
    ...report,
    unanswered: {
      candidate: resolvedRows.filter(({ candidate }) => candidate === null).length,
      incumbent: resolvedRows.filter(({ incumbent }) => incumbent === null).length,
    },
    unbiasedShare: noteClassUnbiasedShare(includedLabels, included.length, actionableNotes),
  }
}
