import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { listChanges } from './change.ts'

const change = {
  id: '01990000-0000-7000-8000-000000003010',
  taskKey: 'DEV-3010',
  currentStage: 'release',
  outcome: null,
} as LifecycleChangeRecord
const attempt = {
  stage: 'release',
  attempt: 2,
  status: 'failed',
  error: 'deploy failed',
  remedy: 'retry release',
} as LifecycleAttemptRecord

test('change list presents unfiltered and failed-after-land pages with continuation', async () => {
  const inputs: unknown[] = []
  const output: string[] = []
  const service = {
    listWithForwardFailures: async (input: unknown) => {
      inputs.push(input)
      return {
        items: [
          {
            id: change.id,
            taskKey: change.taskKey,
            currentStage: change.currentStage,
            outcome: change.outcome,
            failedForwardStages: [
              { stage: attempt.stage, error: attempt.error, remedy: attempt.remedy },
            ],
          },
        ],
        nextCursor: change.id,
      }
    },
  } as unknown as ReturnType<typeof lifecycleService>
  const ports = {
    currentProject: () => 'alpha',
    registeredProject: () => true,
    project: async () => ({ id: 'project-id', destinationSpaceId: 'space-id' }) as never,
    service,
    present: (line: string) => output.push(line),
  }
  await listChanges({}, ports)
  await listChanges({ failedAfterLand: true, after: change.id }, ports)
  expect(inputs).toEqual([
    { projectId: 'project-id', after: undefined, failedAfterLand: undefined },
    { projectId: 'project-id', after: change.id, failedAfterLand: true },
  ])
  expect(output).toContain(
    `${change.id} DEV-3010; current stage: release; outcome: none; failed forward stages: release (error: deploy failed; remedy: retry release)`,
  )
  expect(output.at(-1)).toBe(
    `More changes remain; run: ${PLATFORM_SLUG} change list --project alpha --failed-after-land --after ${change.id}`,
  )
})

test('change list presents JSON rows and a JSON continuation command', async () => {
  const output: string[] = []
  const row = {
    id: change.id,
    taskKey: change.taskKey,
    currentStage: change.currentStage,
    outcome: change.outcome,
    failedForwardStages: [{ stage: attempt.stage, error: attempt.error, remedy: attempt.remedy }],
  }
  await listChanges(
    { json: true },
    {
      currentProject: () => 'alpha',
      registeredProject: () => true,
      project: async () => ({ id: 'project-id', destinationSpaceId: 'space-id' }) as never,
      service: {
        listWithForwardFailures: async () => ({ items: [row], nextCursor: change.id }),
      } as unknown as ReturnType<typeof lifecycleService>,
      present: (line) => output.push(line),
    },
  )
  const presented = JSON.parse(output.join('\n')) as {
    changes: unknown[]
    nextCursor: string | null
    nextCommand: string | null
  }
  expect(presented.changes).toEqual([row])
  expect(presented.nextCursor).toBe(change.id)
  expect(presented.nextCommand).toEndWith('--json')
})

test('change list propagates record unavailability without printing an empty list', async () => {
  const output: string[] = []
  const service = {
    listWithForwardFailures: async () => {
      throw new Error(`record unavailable; run ${PLATFORM_SLUG} record doctor`)
    },
  } as unknown as ReturnType<typeof lifecycleService>
  await expect(
    listChanges(
      {},
      {
        currentProject: () => 'alpha',
        registeredProject: () => true,
        project: async () => ({ id: 'project-id', destinationSpaceId: 'space-id' }) as never,
        service,
        present: (line) => output.push(line),
      },
    ),
  ).rejects.toThrow(`record unavailable; run ${PLATFORM_SLUG} record doctor`)
  expect(output).toEqual([])
})

test('change list gives unknown projects the documented project-list remedy', async () => {
  await expect(
    listChanges(
      { project: 'missing' },
      {
        currentProject: () => null,
        registeredProject: () => false,
        project: async () => ({}) as never,
        service: {} as ReturnType<typeof lifecycleService>,
        present: () => undefined,
      },
    ),
  ).rejects.toThrow(`no project missing; run ${PLATFORM_SLUG} project list`)
})

test('change list describes an empty page by its filter', async () => {
  const output: string[] = []
  const ports = {
    currentProject: () => 'alpha',
    registeredProject: () => true,
    project: async () => ({ id: 'project-id', destinationSpaceId: 'space-id' }) as never,
    service: {
      listWithForwardFailures: async () => ({ items: [], nextCursor: null }),
    } as unknown as ReturnType<typeof lifecycleService>,
    present: (line: string) => output.push(line),
  }
  await listChanges({ failedAfterLand: true }, ports)
  await listChanges({ after: change.id }, ports)
  await listChanges({}, ports)
  expect(output).toEqual([
    'No change failed after landing for alpha.',
    'No more changes are recorded for alpha.',
    'No changes are recorded for alpha.',
  ])
})
