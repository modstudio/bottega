// concern: note-duplicate-question
/** Selects note pairs, asks the duplicate question, and records observed outcomes. */

import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { notePoint } from '../../shared/note-point.ts'
import { newRecordId } from '../../shared/record-id.ts'
import { startTypedQuestionCredentialResolution } from '../../shared/typed-question/client.ts'
import type { NoulQuestion } from '../../shared/typed-question/registry.ts'
import { db, nowIso, writeTransaction } from './db.ts'
import {
  type DuplicateQuestionNote,
  noteDuplicateQuestionCandidates,
  type RankedDuplicateQuestionNote,
} from './note-duplicate-candidates.ts'
import {
  insertTypedQuestionOutcomes,
  type NoteDuplicateOutcomeSource,
} from './typed-question-outcome.ts'
import { askHubTypedQuestion } from './typed-question-service.ts'

export const NOTE_DUPLICATE_QUESTION: NoulQuestion = {
  id: 'note_duplicate',
  version: 1,
  type: 'noul',
  threshold: 0.8,
  instructions:
    'These are two one-line engineering observations filed in the same project. Judge whether they report the same underlying problem, so that the second is another sighting of the first.',
}

export const NOTE_PAIR_SUBJECT_KIND = 'note-pair'
export const startNoteDuplicateCredentialResolution = startTypedQuestionCredentialResolution
/** Hex characters of the new text's hash at the end of a note-pair subject ref. */
const SUBJECT_REF_HASH_HEX = 16
export const NOTE_DUPLICATE_CONCURRENCY = 8

export function noteTextHash(text: string): string {
  return createHash('sha256').update(notePoint(text)).digest('hex').slice(0, SUBJECT_REF_HASH_HEX)
}

export function notePairSubjectRef(existingRecordId: string, text: string): string {
  return `${existingRecordId}:${noteTextHash(text)}`
}

export function parseNotePairSubjectRef(
  subjectRef: string,
): { existingId: string; hash: string } | null {
  const separator = subjectRef.lastIndexOf(':')
  if (separator < 1) return null
  const existingId = subjectRef.slice(0, separator)
  const hash = subjectRef.slice(separator + 1)
  return /^[0-9a-f]{16}$/.test(hash) ? { existingId, hash } : null
}

export function compareNoteFilingOrder(
  left: { created_at: string; record_id: string },
  right: { created_at: string; record_id: string },
): number {
  return (
    left.created_at.localeCompare(right.created_at) || left.record_id.localeCompare(right.record_id)
  )
}

type AskedNote<T> = { note: T; probability: number }

export function jevOnlyDuplicateCandidates<T extends { record_id: string }>(
  lexical: readonly T[],
  asked: readonly AskedNote<T>[],
): Array<T & { probability: number }> {
  const lexicalIds = new Set(lexical.map((candidate) => candidate.record_id))
  return asked
    .filter(
      ({ note, probability }) =>
        probability >= NOTE_DUPLICATE_QUESTION.threshold && !lexicalIds.has(note.record_id),
    )
    .map(({ note, probability }) => ({ ...note, probability }))
}

export async function askNoteDuplicateQuestions<T extends DuplicateQuestionNote>(
  notes: readonly T[],
  project: string,
  text: string,
  ask = askHubTypedQuestion,
): Promise<AskedNote<RankedDuplicateQuestionNote<T>>[]> {
  const candidates = noteDuplicateQuestionCandidates(notes, project, text)
  const results: Array<AskedNote<RankedDuplicateQuestionNote<T>> | null> = new Array(
    candidates.length,
  )
  let cursor = 0
  const worker = async () => {
    while (cursor < candidates.length) {
      const index = cursor++
      const note = candidates[index]!
      const answer = await ask({
        question: NOTE_DUPLICATE_QUESTION,
        subjectKind: NOTE_PAIR_SUBJECT_KIND,
        subjectRef: notePairSubjectRef(note.record_id, text),
        state: { existing: notePoint(note.text), new: notePoint(text) },
      })
      const probability = answer && 'noul' in answer ? answer.noul : null
      results[index] = probability === null ? null : { note, probability }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(NOTE_DUPLICATE_CONCURRENCY, candidates.length) }, worker),
  )
  return results.filter((result): result is AskedNote<RankedDuplicateQuestionNote<T>> =>
    Boolean(result),
  )
}

/** Pairs asked for this text whose existing note is in the filing's project. */
function recordedSubjectRefs(text: string, project: string, database: Database): string[] {
  const suffix = `:${noteTextHash(text)}`
  return database
    .query<{ subject_ref: string }, [number, string, number, string, string]>(
      `SELECT DISTINCT answer.subject_ref FROM typed_question_answer answer
       JOIN note ON note.record_id = substr(answer.subject_ref, 1, length(answer.subject_ref) - ? - 1)
       WHERE answer.question_id=? AND answer.question_version=?
         AND answer.subject_ref LIKE '%' || ? AND note.project=?`,
    )
    .all(
      SUBJECT_REF_HASH_HEX,
      NOTE_DUPLICATE_QUESTION.id,
      NOTE_DUPLICATE_QUESTION.version,
      suffix,
      project,
    )
    .map((row) => row.subject_ref)
}

function insertOutcomes(
  subjectRefs: readonly string[],
  label: boolean,
  source: NoteDuplicateOutcomeSource,
): void {
  if (!subjectRefs.length) return
  const at = nowIso()
  writeTransaction((conn) => {
    insertTypedQuestionOutcomes(
      conn,
      subjectRefs.map((subjectRef) => ({
        recordId: newRecordId(),
        questionId: NOTE_DUPLICATE_QUESTION.id,
        questionVersion: NOTE_DUPLICATE_QUESTION.version,
        subjectRef,
        label: Number(label),
        source,
        createdAt: at,
      })),
    )
  })
}

/**
 * The filer's answer to the pairs it was given: the one it named as the same, or the ones it was
 * shown and filed past with --new. A pair nobody was shown gets no answer.
 */
export function recordNoteDuplicateOutcomes(
  text: string,
  project: string,
  ruling:
    | { source: 'same-as'; existingId: string }
    | { source: 'new'; shownIds: readonly string[] },
): void {
  const answeredIds = ruling.source === 'same-as' ? [ruling.existingId] : ruling.shownIds
  const answered = new Set(answeredIds.map((recordId) => notePairSubjectRef(recordId, text)))
  const refs = recordedSubjectRefs(text, project, db()).filter((ref) => answered.has(ref))
  insertOutcomes(refs, ruling.source === 'same-as', ruling.source)
}

function pairWasAsked(subjectRef: string): boolean {
  return Boolean(
    db()
      .query(
        `SELECT 1 FROM typed_question_answer WHERE question_id=? AND question_version=?
         AND subject_ref=? AND answer_json IS NOT NULL AND error IS NULL`,
      )
      .get(NOTE_DUPLICATE_QUESTION.id, NOTE_DUPLICATE_QUESTION.version, subjectRef),
  )
}

async function ensurePairWasAsked(
  existing: { record_id: string; text: string },
  newText: string,
  ask = askHubTypedQuestion,
): Promise<boolean> {
  const subjectRef = notePairSubjectRef(existing.record_id, newText)
  if (pairWasAsked(subjectRef)) return true
  return Boolean(
    await ask({
      question: NOTE_DUPLICATE_QUESTION,
      subjectKind: NOTE_PAIR_SUBJECT_KIND,
      subjectRef,
      state: { existing: notePoint(existing.text), new: notePoint(newText) },
    }),
  )
}

export async function recordNoteDuplicateMerge(
  targetRecordId: string,
  sourceText: string,
  ask = askHubTypedQuestion,
): Promise<boolean> {
  const subjectRef = notePairSubjectRef(targetRecordId, sourceText)
  const target = db()
    .query<{ record_id: string; text: string }, [string]>(
      'SELECT record_id,text FROM note WHERE record_id=?',
    )
    .get(targetRecordId)
  if (target && (await ensurePairWasAsked(target, sourceText, ask))) {
    insertOutcomes([subjectRef], true, 'merge')
    return true
  }
  return false
}

export async function recordNoteDuplicateDistinct(
  firstRecordId: string,
  secondRecordId: string,
  ask = askHubTypedQuestion,
  liveNotes?: { record_id: string; project: string; text: string; created_at: string }[],
): Promise<boolean> {
  if (firstRecordId === secondRecordId) throw new Error('a note cannot be distinct from itself')
  const notes =
    liveNotes ??
    db()
      .query<
        { record_id: string; project: string; text: string; created_at: string },
        [string, string]
      >('SELECT record_id,project,text,created_at FROM note WHERE record_id IN (?,?)')
      .all(firstRecordId, secondRecordId)
  if (notes.length !== 2) throw new Error('both distinct notes must exist')
  if (notes[0]!.project !== notes[1]!.project)
    throw new Error('notes from different projects cannot be ruled distinct')
  notes.sort(compareNoteFilingOrder)
  const [existing, newer] = notes as [(typeof notes)[number], (typeof notes)[number]]
  if (await ensurePairWasAsked(existing, newer.text, ask)) {
    insertOutcomes([notePairSubjectRef(existing.record_id, newer.text)], false, 'distinct')
    return true
  }
  return false
}

export function noteDuplicateGoverningOutcome(
  database: Database,
  subjectRef: string,
  ignoredSource: NoteDuplicateOutcomeSource | null = null,
): { label: boolean; source: NoteDuplicateOutcomeSource } | null {
  const row = database
    .query<
      { label: number; source: NoteDuplicateOutcomeSource },
      [string, number, string, string | null]
    >(
      `SELECT label,source FROM typed_question_outcome
       WHERE question_id=? AND question_version=? AND subject_ref=? AND source IS NOT ?
       ORDER BY (source IN ('merge','distinct')) DESC, created_at DESC, record_id DESC LIMIT 1`,
    )
    .get(NOTE_DUPLICATE_QUESTION.id, NOTE_DUPLICATE_QUESTION.version, subjectRef, ignoredSource)
  return row ? { label: Boolean(row.label), source: row.source } : null
}

export function noteDuplicateLabel(database: Database, subjectRef: string): boolean | null {
  return noteDuplicateGoverningOutcome(database, subjectRef)?.label ?? null
}

/** What somebody answered about this pair; the old automatic `filed` rows answer nothing. */
export function noteDuplicateAnswer(database: Database, subjectRef: string): boolean | null {
  return noteDuplicateGoverningOutcome(database, subjectRef, 'filed')?.label ?? null
}
