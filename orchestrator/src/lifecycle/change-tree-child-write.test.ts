import { expect, test } from 'bun:test'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { writeChangeTreeChild } from './change-tree-child-write.ts'
import type { LifecycleService } from './lifecycle-service.ts'

test('re-creating a released child clears its absent observation before provisioning', async () => {
  const events: string[] = []
  const released: LifecycleResourceRecord = {
    id: 'child',
    changeId: 'change',
    parentId: 'tree',
    name: 'compose',
    machine: 'machine',
    kind: 'compose',
    path: null,
    branch: null,
    desired: 'released',
    observed: 'absent',
    observedAt: null,
    epoch: 1,
    undo: { project: 'compose' },
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
  }
  const service = {
    writeResourceIntent: async () => {
      events.push('intent')
      return released
    },
    writeResourceObservation: async (_id: string, input: { desired: string; observed: string }) => {
      events.push(`observation:${input.desired}:${input.observed}`)
      return { ...released, desired: 'present' }
    },
  } as unknown as LifecycleService
  const child = await writeChangeTreeChild(
    {
      changeId: 'change',
      ownerSession: 'session',
      epoch: 2,
      tree: { id: 'tree', machine: 'machine' },
      service,
      destination: { destinationSpaceId: 'space' },
    },
    { kind: 'compose', name: 'compose', undo: released.undo },
  )
  expect(events).toEqual(['intent', 'observation:present:unknown'])
  expect(child.desired).toBe('present')
})
