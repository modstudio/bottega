// concern: note classification CLI
/** Parses and renders note_class asking, answer reads, and blind samples. */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectOf } from './attribute.ts'
import { recordNoteClassLabels } from './note-class-label-service.ts'
import { drawNoteClassSample, noteClassSampleJson } from './note-classification-draw.ts'
import { classifyProjectNotes, readProjectNoteClassAnswers } from './note-classification-service.ts'
import { commandNoteReference, noteCommandSpace } from './note-command-space.ts'

export type NoteClassifyOptions = { version: string; project?: string }
export type NoteClassLabelOptions = { version: string; file: string }
export type NoteClassAnswersOptions = {
  version: string
  project?: string
  json?: boolean
  sample?: boolean
  seed?: string
  out?: string
  perClass?: string
  none?: string
  include?: string[]
}

function positiveInteger(value: string, flag: string, allowZero = false): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || (allowZero ? parsed < 0 : parsed <= 0))
    throw new Error(`${flag} must be ${allowZero ? 'a non-negative' : 'a positive'} integer`)
  return parsed
}

function versionNumber(value: string): number {
  return positiveInteger(value, '--version')
}

export function selectedProject(explicit: string | undefined): string {
  const project = explicit ?? projectOf(process.cwd())
  if (!project) throw new Error('no project matches the current directory; pass --project <name>')
  return project
}

export async function noteClassifyCommand(
  options: NoteClassifyOptions,
  output: { log(value: string): void } = console,
): Promise<void> {
  const project = selectedProject(options.project)
  const space = await noteCommandSpace()
  const version = versionNumber(options.version)
  const counts =
    space && !space.projects().has(project)
      ? { asked: 0, reused: 0, failed: 0 }
      : await classifyProjectNotes(project, version, undefined, space?.hosted)
  output.log(`asked ${counts.asked}; reused ${counts.reused}; failed ${counts.failed}`)
}

export async function noteClassLabelCommand(
  options: NoteClassLabelOptions,
  output: { log(value: string): void } = console,
): Promise<void> {
  const space = await noteCommandSpace()
  const counts = await recordNoteClassLabels(
    versionNumber(options.version),
    options.file,
    undefined,
    space &&
      ((labels) => Promise.all(labels.map((label) => commandNoteReference(space, label, null)))),
  )
  output.log(`written ${counts.written}; skipped ${counts.skipped}`)
}

export async function noteClassAnswersCommand(
  options: NoteClassAnswersOptions,
  output: { log(value: string): void } = console,
): Promise<void> {
  const project = selectedProject(options.project)
  const version = versionNumber(options.version)
  const space = await noteCommandSpace()
  const answers =
    space && !space.projects().has(project)
      ? []
      : await readProjectNoteClassAnswers(project, version, undefined, space?.hosted)
  if (options.sample) {
    if (options.seed === undefined || options.out === undefined)
      throw new Error('--sample requires --seed <value> and --out <directory>')
    const sample = drawNoteClassSample(answers, {
      version,
      seed: options.seed,
      perClass: positiveInteger(options.perClass ?? '15', '--per-class', true),
      none: positiveInteger(options.none ?? '60', '--none', true),
      include: options.include ?? [],
    })
    const files = noteClassSampleJson(sample)
    mkdirSync(options.out, { recursive: true })
    writeFileSync(join(options.out, 'blind.json'), files.blind)
    writeFileSync(join(options.out, 'key.json'), files.key)
    output.log(
      `wrote ${sample.blind.length} rows to ${join(options.out, 'blind.json')} and key.json`,
    )
    return
  }
  if (options.json) output.log(JSON.stringify(answers))
  else if (answers.length === 0)
    output.log(`no note_class v${version} answers for project ${project}`)
  else
    for (const answer of answers)
      output.log(
        `${answer.label}  v${answer.version}  ${answer.choice}  ${answer.confidence.toFixed(3)}`,
      )
}
