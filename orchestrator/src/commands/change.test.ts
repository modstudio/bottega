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
        project: async () => {
          throw new Error('no project missing')
        },
        service: {} as ReturnType<typeof lifecycleService>,
        present: () => undefined,
      },
    ),
  ).rejects.toThrow(`no project missing; run ${PLATFORM_SLUG} project list`)
})
