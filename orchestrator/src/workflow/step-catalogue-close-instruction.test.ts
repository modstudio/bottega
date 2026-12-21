import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type CloseInstructionDecision,
  closeInstructionTaskTargetErrors,
  unsupportedCloseEvidenceFlags,
} from './step-catalogue-close-instruction.ts'
import type { FloorEntry } from './step-catalogue-definition.ts'
import { parseWorkflowTree } from './workflow-tree.ts'
import { collectWorkflowTree } from './workflow-tree-files.ts'

const decisionCases: Array<{
  name: string
  floors: FloorEntry[]
  body: string
  expected: CloseInstructionDecision
}> = [
  {
    name: 'task evidence on a recorded-artifact floor',
    floors: ['recorded-artifact'],
    body: 'Close this step with `--task <KEY>`.',
    expected: {
      judged: true,
      findings: [
        {
          flag: '--task',
          acceptingFloors: ['tracker-transition', 'task-open-with-notes', 'descendants-closed'],
        },
      ],
    },
  },
  {
    name: 'artifact task evidence on a recorded-artifact floor',
    floors: ['recorded-artifact'],
    body: 'Close this step with `--artifact task:<KEY>`.',
    expected: { judged: true, findings: [] },
  },
  {
    name: 'ruling evidence without a ruling floor',
    floors: ['command-exit'],
    body: 'To close the step, pass `--ruling <question id>`.',
    expected: {
      judged: true,
      findings: [{ flag: '--ruling', acceptingFloors: ['ruling'] }],
    },
  },
  {
    name: 'a templated floor resolves at composition, so its text is not judged',
    floors: ['{{tracker.waitingReview.floor}}'],
    body: 'Close this step with `--task <KEY>`.',
    expected: { judged: false },
  },
  {
    name: 'a flag in a command that does not close the step',
    floors: ['recorded-artifact'],
    body: `Run \`${PLATFORM_SLUG} task show\` with \`--task <KEY>\` to inspect it. Record the result.`,
    expected: { judged: true, findings: [] },
  },
  {
    name: 'task evidence after close this step on',
    floors: ['recorded-artifact'],
    body: 'Close this step on `--task <KEY>`.',
    expected: {
      judged: true,
      findings: [
        {
          flag: '--task',
          acceptingFloors: ['tracker-transition', 'task-open-with-notes', 'descendants-closed'],
        },
      ],
    },
  },
  {
    name: 'task evidence after close the step by passing',
    floors: ['recorded-artifact'],
    body: 'Close the step by passing `--task <KEY>`.',
    expected: {
      judged: true,
      findings: [
        {
          flag: '--task',
          acceptingFloors: ['tracker-transition', 'task-open-with-notes', 'descendants-closed'],
        },
      ],
    },
  },
  {
    name: 'artifact evidence after finish by adding',
    floors: ['tracker-transition'],
    body: 'Finish by adding `--artifact task:<KEY>` to the call.',
    expected: {
      judged: true,
      findings: [
        {
          flag: '--artifact',
          acceptingFloors: [
            'command-exit',
            'recorded-artifact',
            'class-measured',
            'task-open-with-notes',
          ],
        },
      ],
    },
  },
  {
    name: 'run evidence is derived from command-exit floor guidance',
    floors: ['tracker-transition'],
    body: 'Close this step with `--run <run id>`.',
    expected: {
      judged: true,
      findings: [{ flag: '--run', acceptingFloors: ['command-exit'] }],
    },
  },
]

test.each(decisionCases)('$name', ({ floors, body, expected }) => {
  expect(unsupportedCloseEvidenceFlags(floors, body)).toEqual(expected)
})

test('a workflow close command names the cursor task even without close vocabulary', () => {
  expect(
    closeInstructionTaskTargetErrors({
      slug: 'start',
      body: `Hand the epic back with \`${PLATFORM_SLUG} workflow next --cursor <cursor> --task <child>\`.`,
    }),
  ).toEqual([
    'step "start" close instruction names task "<child>"; name the cursor task with {{key}}',
  ])
  expect(
    closeInstructionTaskTargetErrors({
      slug: 'start',
      body: `Hand the epic back with \`${PLATFORM_SLUG} workflow next --cursor <cursor> --task {{key}}\`.`,
    }),
  ).toEqual([])
})

test('authored workflow steps expose every close instruction the decision cannot judge', () => {
  const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url))
  const store = parseWorkflowTree(collectWorkflowTree(repositoryRoot))
  expect(
    store.steps
      .filter((step) => !unsupportedCloseEvidenceFlags(step.floor, step.body).judged)
      .map((step) => step.slug)
      .sort(),
  ).toEqual(['close-task', 'in-review', 'waiting-for-review'])
})

test('workflow tree parsing refuses a mismatched authored close instruction with its remedy', () => {
  expect(() =>
    parseWorkflowTree([
      {
        path: '.agents/workflow-steps/write.md',
        body: `---
title: Write
stage: plan
floor:
  - recorded-artifact
jobs: []
actions: []
autonomy: auto
needs: []
---
Close this step with \`--task <KEY>\`.
`,
      },
    ]),
  ).toThrow(
    '.agents/workflow-steps/write.md: close instruction names --task, which none of its declared floors accept; --task is accepted by tracker-transition, task-open-with-notes, descendants-closed; change the instruction to an accepted flag, or change the floor',
  )
})

const stepFile = (floor: string, close: string) => ({
  path: '.agents/workflow-steps/write.md',
  body: `---
title: Write
stage: plan
floor:
  - ${floor}
jobs: []
actions: []
autonomy: auto
needs: []
---
Close this step with \`${close}\`.
`,
})

test('workflow tree parsing refuses a bare task artifact where no tracker transition is declared', () => {
  expect(() =>
    parseWorkflowTree([stepFile('recorded-artifact', '--artifact task:{{key}}')]),
  ).toThrow(
    'close instruction names --artifact task:{{key}}, which proves only that the task exists; name a posted task comment as --artifact task:{{key}}#comment:<id>',
  )
  expect(() =>
    parseWorkflowTree([stepFile('recorded-artifact', '--artifact task:{{key}}#comment:<id>')]),
  ).not.toThrow()
})
