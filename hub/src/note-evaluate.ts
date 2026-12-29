// concern: note evaluation service
/** Owns the complete read, evaluate, curate, rank, and record pipeline. */

import { readLiveSeedClasses, runNoteClassPass } from './note-classification.ts'
import { consolidateProposedClasses } from './note-consolidation.ts'
import { curateEvaluationNotes } from './note-curation.ts'
import { rankNoteClasses } from './note-curation-decisions.ts'
import { evaluateNotePairs, noteEvaluationBody } from './note-evaluation.ts'
import {
  appendCurationRecord,
  appendEvaluationRecordData,
  formatNoteEvaluationSummary,
  noteEvaluationBaseData,
} from './note-evaluation-record.ts'
import { listProjectSlimNotes } from './note-read.ts'
import { writeNoteEvaluationRecord } from './orch.ts'
import { projects } from './projects.ts'

type Dependencies = {
  registeredProject(project: string): { path: string } | null
  listNotes: typeof listProjectSlimNotes
  evaluatePairs: typeof evaluateNotePairs
  readSeed: typeof readLiveSeedClasses
  classPass: typeof runNoteClassPass
  curate: typeof curateEvaluationNotes
  consolidate: typeof consolidateProposedClasses
  rank: typeof rankNoteClasses
  appendRecord: typeof appendCurationRecord
  writeRecord: typeof writeNoteEvaluationRecord
  now(): string
}

const dependencies: Dependencies = {
  registeredProject: (project) =>
    projects().find((candidate) => candidate.name === project) ?? null,
  listNotes: listProjectSlimNotes,
  evaluatePairs: evaluateNotePairs,
  readSeed: readLiveSeedClasses,
  classPass: runNoteClassPass,
  curate: curateEvaluationNotes,
  consolidate: consolidateProposedClasses,
  rank: rankNoteClasses,
  appendRecord: appendCurationRecord,
  writeRecord: writeNoteEvaluationRecord,
  now: () => new Date().toISOString(),
}

export async function evaluateNotes(
  project: string,
  options: {
    skipCurate: boolean
    emit(summary: string): void
    hosted?: Parameters<typeof listProjectSlimNotes>[0]['hosted']
  },
  deps: Dependencies = dependencies,
): Promise<void> {
  const registered = deps.registeredProject(project)
  if (!registered) throw new Error(`unknown project '${project}'`)
  const [actionable, all] = await Promise.all([
    deps.listNotes({ project, actionable: true, hosted: options.hosted }),
    deps.listNotes({ project, hosted: options.hosted }),
  ])
  const notes = actionable.notes
  const result = await deps.evaluatePairs(project, notes, all.notes)
  const at = deps.now()
  const baseData = noteEvaluationBaseData(result)
  const baseBody = noteEvaluationBody(project, notes.length, at, result)
  let body = appendEvaluationRecordData(baseBody, baseData)
  let summary = formatNoteEvaluationSummary({ project, noteCount: notes.length, at, result })
  if (!options.skipCurate) {
    const { classes: seed, unavailable } = await deps.readSeed(project)
    const classPassResult = await deps.classPass(notes, seed)
    const classPass = unavailable ? { ...classPassResult, status: unavailable } : classPassResult
    const curation = await deps.curate(registered.path, classPass.remaining, result.clusters, seed)
    const rawProposals = [...classPass.proposals, ...curation.proposals]
    const consolidation = await deps.consolidate(registered.path, rawProposals, seed)
    const ranking = deps.rank(notes, consolidation.proposals, seed)
    body = deps.appendRecord(
      baseBody,
      baseData,
      classPass,
      curation,
      rawProposals,
      ranking,
      consolidation,
    )
    summary = formatNoteEvaluationSummary({
      project,
      noteCount: notes.length,
      at,
      result,
      classPass,
      curation,
      consolidation,
      ranking,
    })
  }
  options.emit(summary)
  if (options.hosted?.recordSpace)
    await deps.writeRecord(project, body, undefined, options.hosted.recordSpace)
  else await deps.writeRecord(project, body)
}
