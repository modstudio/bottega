import { expect, test } from 'bun:test'
import type { LifecycleFlowPosition } from '../../../shared/lifecycle-contract.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'
import { projectLifecycleChangeRecorded } from './project-lifecycle-change-recorded.ts'

const project = {
  recordId: 'project-a',
  name: 'project-a',
  path: '/project-a',
  settings: {},
} as Parameters<typeof projectLifecycleChangeRecorded>[0]
const destination = { destinationSpaceId: 'space-a' }

function change(projectId = project.recordId): LifecycleFlowPosition['change'] {
  return { id: 'change-a', projectId } as LifecycleFlowPosition['change']
}

test('a bounded lifecycle lookup records a change from this project', async () => {
  const calls: unknown[][] = []
  const recorded = await projectLifecycleChangeRecorded(project, 'change-a', {
    service: {
      get: async (...args) => {
        calls.push(args)
        return change()
      },
    },
    destination,
  })
  expect(recorded).toBe(true)
  expect(calls).toEqual([['change-a', destination]])
})

test('a change from another project fails the bounded lookup and names that project', async () => {
  await expect(
    projectLifecycleChangeRecorded(project, 'change-a', {
      service: { get: async () => change('project-b') },
      destination,
    }),
  ).rejects.toThrow('belongs to project project-b')
})

test('the lifecycle route exact not-found response proves the change absent', async () => {
  const recorded = await projectLifecycleChangeRecorded(project, 'change-a', {
    service: {
      get: async () => {
        throw new RecordApiRequestError('lifecycle change not found', 'refused', 404)
      },
    },
    destination,
  })
  expect(recorded).toBe(false)
})

test('another 404 remains a failed lifecycle lookup', async () => {
  await expect(
    projectLifecycleChangeRecorded(project, 'change-a', {
      service: {
        get: async () => {
          throw new RecordApiRequestError('project not found', 'refused', 404)
        },
      },
      destination,
    }),
  ).rejects.toThrow('project not found')
})

test('a non-404 remains a failed lifecycle lookup', async () => {
  await expect(
    projectLifecycleChangeRecorded(project, 'change-a', {
      service: {
        get: async () => {
          throw new RecordApiRequestError('record unavailable', 'server', 503)
        },
      },
      destination,
    }),
  ).rejects.toThrow('record unavailable')
})
