// concern: recorded lifecycle children of a change tree

import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { writePresentResourceIntent } from './change-tree-resource-intent.ts'
import type { LifecycleService } from './lifecycle-service.ts'

export type ChangeTreeChild = Pick<
  LifecycleResourceRecord,
  'id' | 'kind' | 'name' | 'desired' | 'observed' | 'undo'
> & {
  id: string
  kind: Exclude<LifecycleResourceRecord['kind'], 'tree'>
  name: string
  desired: 'present'
  observed: 'unknown'
  undo: unknown
}

/** The one write path for a change tree's recorded child resources. */
export async function writeChangeTreeChild(
  input: {
    changeId: string
    ownerSession: string
    epoch: number
    tree: Pick<LifecycleResourceRecord, 'id' | 'machine'>
    service: LifecycleService
    destination: Parameters<LifecycleService['attempts']>[1]
  },
  child: { kind: ChangeTreeChild['kind']; name: string; undo: unknown },
): Promise<ChangeTreeChild> {
  const identity = {
    session: input.ownerSession,
    epoch: input.epoch,
    machine: input.tree.machine,
  }
  const written = await writePresentResourceIntent(
    () =>
      input.service.writeResourceIntent(
        input.changeId,
        {
          ...identity,
          parentId: input.tree.id,
          name: child.name,
          kind: child.kind,
          desired: 'present',
          observed: 'unknown',
          undo: child.undo,
        },
        input.destination,
      ),
    (existing) =>
      input.service.writeResourceObservation(
        existing.id,
        { ...identity, desired: 'present', observed: 'unknown', undo: child.undo },
        input.destination,
      ),
  )
  return {
    id: written.id,
    kind: child.kind,
    name: child.name,
    desired: 'present',
    observed: 'unknown',
    undo: written.undo,
  }
}
