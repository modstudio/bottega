// concern: note classification
/** Reads the live class seed and performs the fail-open Jev class pass. */

import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { notePoint } from '../../shared/note-point.ts'
import { noteClassQuestionForSeed } from './note-class-registry.ts'
import type { CuratorNote, NoteProposal, SeedClass } from './note-curation-decisions.ts'
import { NOTE_DUPLICATE_CONCURRENCY } from './note-duplicate-question.ts'
import { mapConcurrent } from './note-evaluation.ts'
import { projects } from './projects.ts'
import { listTasks } from './task.ts'
import type { TaskRow } from './task-row.ts'
import {
  NOTE_CLASS_ACCEPT_CONFIDENCE,
  NOTE_CLASS_ACCEPT_POLICY,
  NOTE_CLASS_SUBJECT_KIND,
  type NoteClassAcceptPolicy,
} from './typed-question-declarations.ts'
import {
  askHubTypedQuestionWithReuse,
  typedQuestionCredentialAvailability,
} from './typed-question-service.ts'

const CLASS_TITLE = /^Class (C[1-9][0-9]*): (.+)$/
const DEFINITION_CHARACTERS = 600

/** A class is defined by the first paragraph of its task body, or by its name when the body is empty. */
export function classDefinitionFromBody(body: string | null, name: string): string {
  const paragraph =
    (body ?? '')
      .trim()
      .split(/\r?\n\s*\r?\n/)[0]
      ?.trim() ?? ''
  return paragraph ? paragraph.slice(0, DEFINITION_CHARACTERS).trim() : name
}

export function seedClassesFromTasks(tasks: readonly TaskRow[]): SeedClass[] {
  return tasks
    .flatMap((task) => {
      const title = task.title?.match(CLASS_TITLE)
      return title && (task.status_category === 'open' || task.status_category === 'active')
        ? [
            {
              code: title[1]!,
              name: title[2]!,
              definition: classDefinitionFromBody(task.body, title[2]!),
            },
          ]
        : []
    })
    .sort((left, right) => left.code.localeCompare(right.code))
}

export type LiveSeed = { classes: SeedClass[]; unavailable: string | null }

type SeedDependencies = {
  classEpic(project: string): string | null
  children(project: string, epic: string): Promise<TaskRow[]>
}

const seedDependencies: SeedDependencies = {
  classEpic: (project) =>
    projects().find((candidate) => candidate.name === project)?.settings.notes?.classEpic ?? null,
  children: (project, epic) => listTasks({ project, parent: epic }),
}

export function classSeedUnavailable(project: string): string {
  return `Class seed unavailable: project ${project} has no notes.classEpic; set it with ${PLATFORM_SLUG} project set ${project} --settings '{"notes":{"classEpic":"<KEY>"}}'`
}

/** The project's own class seed: the open children of the epic its register entry names. */
export async function readLiveSeedClasses(
  project: string,
  dependencies: SeedDependencies = seedDependencies,
): Promise<LiveSeed> {
  const epic = dependencies.classEpic(project)
  if (!epic) return { classes: [], unavailable: classSeedUnavailable(project) }
  const classes = seedClassesFromTasks(await dependencies.children(project, epic))
  return classes.length
    ? { classes, unavailable: null }
    : {
        classes,
        unavailable: `Class seed unavailable: epic ${epic} holds no open task titled "Class C<n>: <name>"; file the project's classes under it`,
      }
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

function noteClassAcceptConfidence(
  version: number,
  code: string,
  policy: NoteClassAcceptPolicy = NOTE_CLASS_ACCEPT_POLICY,
): number {
  return policy[version]?.[code] ?? NOTE_CLASS_ACCEPT_CONFIDENCE
}

const EMPTY_SEED_STATUS =
  'Jev class pass skipped: the class seed is empty; file an open task titled "Class C<n>: <name>" under the project class epic'

export async function runNoteClassPass(
  notes: readonly CuratorNote[],
  seed: readonly SeedClass[],
  dependencies: ClassPassDependencies = defaultDependencies,
): Promise<NoteClassPass> {
  const question = noteClassQuestionForSeed(seed)
  if (!question)
    return {
      ran: false,
      status: EMPTY_SEED_STATUS,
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
      state: notePoint(note.text),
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
        ? `Jev class pass obtained no answers: the typed-question service returned no answers (note_class v${question.version})`
        : `Jev class pass obtained ${answers}/${notes.length} answers (note_class v${question.version})`,
    answers,
    proposals,
    remaining,
  }
}

const defaultDependencies: ClassPassDependencies = {
  credential: () => typedQuestionCredentialAvailability('Jev class pass obtained no answers'),
  ask: askHubTypedQuestionWithReuse,
}
