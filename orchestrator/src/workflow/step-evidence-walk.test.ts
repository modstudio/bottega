// concern: workflow floor conformance
/** Walks the shipped step catalogue and holds the evidence each step's text names against the real floor decision. */

import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import type { ValidatedArtifactEvidence } from './workflow-artifact-evidence.ts'
import { decideStepOutcome } from './workflow-cursor-transition.ts'
import { selectEpicStartFloors } from './workflow-epic-floor.ts'
import {
  decideCloseFloors,
  decideFloorSatisfaction,
  type FloorDecision,
  type ValidatedEvidence,
} from './workflow-floor.ts'
import type { StepRunObligation, WorkflowRunChainEvidence } from './workflow-run-obligation.ts'
import { expandWorkflowModeSteps } from './workflow-step-sequences.ts'
import { resolveWorkflowStepTemplates } from './workflow-template.ts'
import { parseWorkflowTree } from './workflow-tree.ts'
import { collectWorkflowTree } from './workflow-tree-files.ts'

const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '')
const tracked = parseWorkflowTree(collectWorkflowTree(repositoryRoot))
const WALKED_WORKFLOWS = ['ship-task', 'plan-task', 'fix-defect']

/** What the project composition would substitute; the values only need to be consistent. */
const templateValues: Record<string, string> = {
  'tracker.waitingReview.floor': 'tracker-transition',
  'tracker.inReview.floor': 'tracker-transition',
  'shipTo.closeFloor': 'tracker-transition',
  'tracker.waitingReview.state': 'waiting',
  'tracker.inReview.state': 'in_review',
  'shipTo.closeState': 'done',
  'tracker.states.active': 'in_progress',
  'tracker.states.done': 'done',
}
const trackerStates = {
  in_progress: 'active',
  done: 'done',
  waiting: 'review',
  in_review: 'review',
} as const
const resolveTemplate = (template: string) =>
  template.replace(/\{\{([^{}]+)\}\}/g, (_all, path: string) => templateValues[path] ?? path)

type Sample = {
  step: string
  outcome?: string
  /** The epic floor selection input, for the step that selects between floors. */
  hasChildren?: boolean
  /** Closed by `workflow handoff`, which names no outcome. */
  handoff?: boolean
  evidence: ValidatedEvidence
}

const text = (body = 'Recorded note.'): ValidatedArtifactEvidence => ({
  artifact: { ref: 'attached-text', exists: true, attachedText: { body } },
})
const headings = (...names: string[]) => text(names.map((name) => `## ${name}\nBody.`).join('\n'))
const reviewRead = (): ValidatedArtifactEvidence => ({
  artifact: { ref: 'review-read:0f0f0f0f-0000-4000-8000-000000000001', exists: true },
})
const exec = (output = ''): ValidatedArtifactEvidence => ({
  artifact: { ref: 'exec:7', exists: true },
  exec: {
    id: 7,
    recordId: 'exec-record',
    command: 'bottega tree refresh .',
    argv: ['sh', '-c', 'true'],
    exitCode: 0,
    sessionMatches: true,
    sessionAdoptedCursor: false,
    createdAfterStepActivation: true,
    checkoutLocation: 'branch',
    headCommit: 'abc',
    cursorBranch: 'DEV-1-branch',
    output,
  },
})
const pullRequest = (): ValidatedArtifactEvidence => ({
  artifact: { ref: 'https://github.com/o/r/pull/1', exists: true },
  pullRequest: {
    url: 'https://github.com/o/r/pull/1',
    repository: 'o/r',
    projectRepository: 'o/r',
    state: 'OPEN',
    head: 'DEV-1-branch',
    base: 'main',
    cursorBranch: 'DEV-1-branch',
    trunk: 'main',
  },
})
const ruling = (): NonNullable<ValidatedEvidence['ruling']> => ({
  id: 1,
  answered: true,
  answeredByOperator: true,
  boundToCursor: true,
  boundToStep: true,
  answeredAt: '2026-01-01T00:00:00.000Z',
})
const task = (
  status: string,
  statusCategory: string,
  extra: Partial<NonNullable<ValidatedEvidence['task']>> = {},
): NonNullable<ValidatedEvidence['task']> => ({
  key: 'DEV-1',
  status,
  statusCategory,
  mergedPullRequest: true,
  trackerStates,
  ...extra,
})
const run = (job: string): WorkflowRunChainEvidence => ({
  number: 1,
  job,
  terminal: true,
  needsVerdict: false,
})
const gate = (): Pick<ValidatedEvidence, 'gate' | 'tree'> => ({
  gate: { recordId: 'g', finished: true, exitCode: 0, project: 'p', commit: 'abc' },
  tree: { project: 'p', commit: 'abc' },
})
const openNote = {
  reference: 'note:n1',
  recordId: 'n1',
  label: null,
  promotedTask: 'DEV-1',
  staleAt: null,
}

/** One row per step and declared outcome: the evidence its step text tells the agent to produce. */
const samples: Record<string, Sample> = {}
const row = (sample: Sample, ...artifacts: ValidatedArtifactEvidence[]) => {
  samples[
    sample.outcome
      ? `${sample.step}:${sample.outcome}`
      : sample.handoff
        ? `${sample.step}:handoff`
        : sample.step
  ] = {
    ...sample,
    evidence: { ...sample.evidence, ...(artifacts.length ? { artifacts } : {}) },
  }
}
const artifactRow = (step: string, ...artifacts: ValidatedArtifactEvidence[]) =>
  row({ step, evidence: {} }, ...artifacts)

artifactRow('scope', text())
row({ step: 'rebase-trunk', evidence: {} }, exec())
row({ step: 'review-lenses', evidence: { dispatchRuns: [run('review-lens')] } }, text())
row({ step: 'triage-findings', evidence: { ruling: ruling(), judgedRuns: [] } })
row(
  { step: 'apply-findings', outcome: 'applied', evidence: { dispatchRuns: [run('implement')] } },
  exec(),
)
row({ step: 'apply-findings', outcome: 'architect-fix', evidence: {} }, reviewRead())
row({ step: 'record-review', evidence: {} }, exec())
row({ step: 'docs-deviations', outcome: 'deviations', evidence: { ruling: ruling() } })
row({ step: 'docs-deviations', outcome: 'no-deviations', evidence: {} }, text())
row({ step: 'docs-apply', evidence: {} }, exec())
row({ step: 'run-gate', evidence: gate() })
row({ step: 'acceptance', outcome: 'settled', evidence: {} }, text())
row({ step: 'acceptance', outcome: 'owed', evidence: {} }, text())
row({ step: 'open-pr', evidence: {} }, pullRequest())
row({
  step: 'waiting-for-review',
  outcome: 'review',
  evidence: { task: task('waiting', 'review') },
})
row({
  step: 'waiting-for-review',
  outcome: 'slice',
  evidence: { task: task('in_progress', 'active'), notes: [openNote] },
})
artifactRow('judge-after-ci', text())
row({ step: 'merge-pr', outcome: 'merged', evidence: {} }, exec())
row(
  { step: 'merge-pr', outcome: 'merged-with-residue', evidence: {} },
  {
    ...exec(),
    exec: { ...exec().exec!, exitCode: 20 },
  },
)
row({ step: 'finish-ship-cleanup', evidence: {} }, exec())
artifactRow('judge-after-landing', text())
row({ step: 'promote-release', evidence: {} }, exec())
artifactRow('judge-after-release', text())
row({ step: 'close-task', outcome: 'done', evidence: { task: task('done', 'done') } })
row({
  step: 'close-task',
  outcome: 'partial',
  evidence: { task: task('in_progress', 'active'), notes: [openNote] },
})
row({ step: 'dedupe', evidence: { ruling: ruling() } })
row({ step: 'refresh', evidence: {} }, exec())
row({ step: 'discover', evidence: { ruling: ruling() } })
row({ step: 'research', outcome: 'schema-or-names', evidence: {} }, headings('Overlap search'))
row({ step: 'research', outcome: 'neither', evidence: {} }, headings('Overlap search'))
artifactRow('prior-art', text())
const design = ['Conformance', 'Database changes', 'New significant names']
row({ step: 'design', outcome: 'schema-or-names', evidence: {} }, headings(...design))
row({ step: 'design', outcome: 'neither', evidence: {} }, headings(...design))
row({ step: 'design-signoff', outcome: 'approved', evidence: { ruling: ruling() } })
row({ step: 'design-signoff', outcome: 'revise', evidence: { ruling: ruling() } })
artifactRow('decompose', text())
row({ step: 'signoff', evidence: { ruling: { ...ruling(), answeredByOperator: false } } })
artifactRow('write', text())
const dispatched = { dispatchRuns: [run('implement')] }
row({
  step: 'start',
  outcome: 'epic-done',
  hasChildren: true,
  evidence: {
    task: task('done', 'done'),
    descendants: [
      { key: 'DEV-2', status: 'done', statusCategory: 'done' },
      { key: 'DEV-3', status: 'dropped', statusCategory: 'dropped' },
    ],
  },
})
row({ step: 'start', outcome: 'no-ship', evidence: { task: task('done', 'done') } })
/** The leaf path hands off with no outcome once its implementation run is judged. */
row({
  step: 'start',
  handoff: true,
  evidence: { task: task('in_progress', 'active'), ...dispatched },
})
artifactRow('reproduce', text())
row({ step: 'recurrence', outcome: 'new-symptom', evidence: {} }, text())
row({ step: 'recurrence', outcome: 'original-fix-wrong', evidence: {} }, text())
artifactRow('defect-pick', text())
row({ step: 'diagnose', outcome: 'schema-or-names', evidence: {} }, text())
row({ step: 'diagnose', outcome: 'neither', evidence: {} }, text())
row({ step: 'measure-class', evidence: { className: 'floor mismatch' } }, exec('3\n'))
row({ step: 'implement-fix', evidence: dispatched }, text())
row({ step: 'verify', evidence: {} }, exec())
artifactRow('blast-radius', text())
artifactRow('docs-gather', text())
artifactRow('cohort-group', text())
artifactRow('observe-release', text())

/** Every step and declared outcome of the walked workflows, as table keys. */
function catalogueKeys(): string[] {
  const keys = new Set<string>()
  for (const workflow of tracked.workflows.filter(({ slug }) => WALKED_WORKFLOWS.includes(slug)))
    for (const mode of workflow.definition.modes)
      for (const { slug } of expandWorkflowModeSteps(mode.steps, tracked.sequences)) {
        const outcomes = tracked.steps.find((step) => step.slug === slug)?.outcomes
        if (!outcomes?.length) keys.add(slug)
        for (const outcome of outcomes ?? []) keys.add(`${slug}:${outcome}`)
      }
  return [...keys]
}

/** Drives the production close decision: close floors, epic selection, then the floor decision. */
function decideClose(sample: Sample): FloorDecision {
  const catalogued = tracked.steps.find((step) => step.slug === sample.step)!
  const resolved = resolveWorkflowStepTemplates(catalogued, resolveTemplate)
  const step = { ...catalogued, ...resolved }
  const floors = decideCloseFloors(step, sample.outcome).filter(
    ({ kind }) => kind !== 'review-owed',
  )
  const obligation: StepRunObligation = {
    slug: step.slug,
    jobs: step.jobs,
    ...(step.dispatch ? { dispatch: step.dispatch } : {}),
    ...(step.dispatchWaivedBy ? { dispatchWaivedBy: step.dispatchWaivedBy } : {}),
    ...(step.judges ? { judges: step.judges } : {}),
    ...(sample.outcome ? { closeOutcome: sample.outcome } : {}),
  }
  return decideFloorSatisfaction({
    floors: selectEpicStartFloors(floors, {
      workflow: 'plan-task',
      step: step.slug,
      hasChildren: sample.hasChildren ?? false,
    }),
    evidence: sample.evidence,
    enforcement: 'floors',
    finishing: false,
    openObligations: [],
    workflowKey: 'DEV-1',
    cursorNumber: 1,
    step: obligation,
  })
}

describe('step evidence walk', () => {
  test('every step and declared outcome of the walked workflows has a sample row', () => {
    const missing = catalogueKeys().filter((key) => samples[key] === undefined)
    expect(missing).toEqual([])
  })

  test('every sample row names a catalogue step', () => {
    const known = new Set(tracked.steps.map(({ slug }) => slug))
    expect(Object.values(samples).filter(({ step }) => !known.has(step))).toEqual([])
  })

  test.each(Object.keys(samples))(
    'the floor accepts the evidence its step text names: %s',
    (key) => {
      const sample = samples[key]!
      const catalogued = tracked.steps.find((step) => step.slug === sample.step)!
      if (!sample.handoff)
        expect(decideStepOutcome(sample.step, catalogued.outcomes, sample.outcome)).toEqual({
          action: 'allow',
        })
      const decision = decideClose(sample)
      expect(decision.action === 'refuse' ? decision.message : 'allow').toBe('allow')
    },
  )
})

describe('the repairs each refuse the evidence they do not accept', () => {
  test('a done epic closes at start; an epic with an open descendant is refused', () => {
    const epic = samples['start:epic-done']!
    const open = {
      ...epic,
      evidence: {
        ...epic.evidence,
        descendants: [{ key: 'DEV-2', status: 'in_progress', statusCategory: 'active' }],
      },
    }
    const decision = decideClose(open)
    expect(decision.action === 'refuse' ? decision.message : '').toContain(
      'floor descendants-closed is unmet; unfinished descendants: DEV-2',
    )
  })

  test('an active epic with every descendant done still closes at start', () => {
    const epic = samples['start:epic-done']!
    const active = { ...epic, evidence: { ...epic.evidence, task: task('in_progress', 'active') } }
    expect(decideClose(active).action).toBe('allow')
  })

  test('no-ship is refused while the task has not read back as done and no run exists', () => {
    const sample = samples['start:no-ship']!
    const decision = decideClose({
      ...sample,
      evidence: { task: task('in_progress', 'active') },
    })
    expect(decision.action === 'refuse' ? decision.message : '').toContain(
      'dispatch obligation is unmet',
    )
  })

  test('architect-fix with no review read and no run is refused', () => {
    const sample = samples['apply-findings:architect-fix']!
    const decision = decideClose({ ...sample, evidence: {} })
    expect(decision.action).toBe('refuse')
  })

  test('architect-fix with a text attachment and no run is refused by the dispatch obligation', () => {
    const sample = samples['apply-findings:architect-fix']!
    const decision = decideClose({ ...sample, evidence: { artifacts: [text()] } })
    expect(decision.action === 'refuse' ? decision.message : '').toContain(
      'dispatch obligation is unmet',
    )
  })

  test('a bare close of apply-findings with neither a run nor a read is refused', () => {
    const sample = samples['apply-findings:applied']!
    expect(decideClose({ ...sample, evidence: { artifacts: [exec()] } }).action).toBe('refuse')
  })
})
