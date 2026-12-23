// concern: note classification
/** Reads the live class seed and performs the fail-open Jev class pass. */

import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  NOTE_CLASS_REGISTRY,
  noteClassQuestionForSeed,
  selectNoteClassQuestion,
} from './note-class-registry.ts'
import type { CuratorNote, NoteProposal, SeedClass } from './note-curation-decisions.ts'
import { NOTE_DUPLICATE_CONCURRENCY } from './note-duplicate-question.ts'
import { mapConcurrent } from './note-evaluation.ts'
import { listTasks } from './task.ts'
import type { TaskRow } from './task-row.ts'
import {
  NOTE_CLASS_ACCEPT_CONFIDENCE,
  NOTE_CLASS_ACCEPT_POLICY,
  NOTE_CLASS_QUESTIONS,
  NOTE_CLASS_SUBJECT_KIND,
  type NoteClassAcceptPolicy,
} from './typed-question-declarations.ts'
import {
  askHubTypedQuestionWithReuse,
  typedQuestionCredentialAvailability,
} from './typed-question-service.ts'

const NOTE_CLASS_EPIC = 'DEV-2079'

const CLASS_TITLE = /^Class (C[1-9][0-9]*): (.+)$/

export function seedClassesFromTasks(tasks: readonly TaskRow[]): SeedClass[] {
  const liveClasses = tasks.flatMap((task) => {
    const title = task.title?.match(CLASS_TITLE)
    return title && (task.status_category === 'open' || task.status_category === 'active')
      ? [{ task, code: title[1]!, name: title[2]! }]
      : []
  })
  const question = selectNoteClassQuestion(liveClasses.map(({ code }) => code))
  return liveClasses
    .flatMap(({ task, code, name }) => {
      const definition =
        NOTE_CLASS_REGISTRY[code] ?? (question ?? NOTE_CLASS_FALLBACK_QUESTION).criteria[code]
      return definition
        ? [{ code, name, definition }]
        : [{ code, name, definition: task.body?.trim() || name }]
    })
    .sort((left, right) => left.code.localeCompare(right.code))
}

export async function readLiveSeedClasses(project = PLATFORM_SLUG): Promise<SeedClass[]> {
  return seedClassesFromTasks(await listTasks({ project, parent: NOTE_CLASS_EPIC }))
}

type ClassPassDependencies = {
  credential(): Promise<{ available: true } | { available: false; reason: string }>
  ask: typeof askHubTypedQuestionWithReuse
  acceptPolicy?: NoteClassAcceptPolicy
}

export type NoteClassPass = {
  ran: boolean
  status: string
  answers: number
  proposals: NoteProposal[]
  remaining: CuratorNote[]
}

const NOTE_CLASS_FALLBACK_QUESTION = NOTE_CLASS_QUESTIONS.find(({ version }) => version === 1)!

function noteClassAcceptConfidence(
  version: number,
  code: string,
  policy: NoteClassAcceptPolicy = NOTE_CLASS_ACCEPT_POLICY,
): number {
  return policy[version]?.[code] ?? NOTE_CLASS_ACCEPT_CONFIDENCE
}

function classPassRefusal(seed: readonly SeedClass[]): string {
  const seedCodes = [...new Set(seed.map(({ code }) => code))].sort()
  return `Jev class pass skipped: no seed code (${seedCodes.join(',') || 'none'}) has a definition; add the code's definition to the note class registry`
}

function omittedSuffix(omitted: readonly string[]): string {
  return omitted.length
    ? `; omitted ${omitted.join(',')} with no definition: add the code's definition to the note class registry`
    : ''
}

export async function runNoteClassPass(
  notes: readonly CuratorNote[],
  seed: readonly SeedClass[],
  dependencies: ClassPassDependencies = defaultDependencies,
): Promise<NoteClassPass> {
  const { question, omitted } = noteClassQuestionForSeed(seed.map(({ code }) => code))
  if (!question)
    return {
      ran: false,
      status: classPassRefusal(seed),
      answers: 0,
      proposals: [],
      remaining: [...notes],
    }
  const credential = await dependencies.credential()
  if (!credential.available)
    return {
      ran: false,
      status: credential.reason,
      answers: 0,
      proposals: [],
      remaining: [...notes],
    }
  const seedCodes = new Set(seed.map(({ code }) => code))
  const results = await mapConcurrent(notes, NOTE_DUPLICATE_CONCURRENCY, (note) =>
    dependencies.ask({
      question,
      subjectKind: NOTE_CLASS_SUBJECT_KIND,
      subjectRef: note.record_id,
      state: note.text,
    }),
  )
  const proposals: NoteProposal[] = []
  const remaining: CuratorNote[] = []
  let answers = 0
  notes.forEach((note, index) => {
    const result = results[index]
    if (result) answers++
    const answer = result?.answer
    if (
      answer &&
      'choice' in answer &&
      seedCodes.has(answer.choice) &&
      answer.confidence >=
        noteClassAcceptConfidence(question.version, answer.choice, dependencies.acceptPolicy)
    ) {
      proposals.push({
        label: note.label,
        class: { seed: answer.choice },
        duplicate_of: null,
        still_holds: 'unsure',
        reason: `note_class v${question.version} confidence ${answer.confidence.toFixed(3)}`,
        source: 'jev',
      })
    } else remaining.push(note)
  })
  return {
    ran: true,
    status:
      notes.length > 0 && answers === 0
        ? `Jev class pass obtained no answers: the typed-question service returned no answers (note_class v${question.version})${omittedSuffix(omitted)}`
        : `Jev class pass obtained ${answers}/${notes.length} answers (note_class v${question.version})${omittedSuffix(omitted)}`,
    answers,
    proposals,
    remaining,
  }
}

const defaultDependencies: ClassPassDependencies = {
  credential: () => typedQuestionCredentialAvailability('Jev class pass obtained no answers'),
  ask: askHubTypedQuestionWithReuse,
}
