// concern: recorded lifecycle children of a change tree

import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import type { LifecycleService } from './lifecycle-service.ts'

export type ChangeTreeChild = Pick<
  LifecycleResourceRecord,
  'id' | 'kind' | 'name' | 'observed' | 'undo'
> & {
  id: string
  kind: Exclude<LifecycleResourceRecord['kind'], 'tree'>
  name: string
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
  const written = await input.service.writeResourceIntent(
    input.changeId,
    {
      session: input.ownerSession,
      epoch: input.epoch,
      machine: input.tree.machine,
      parentId: input.tree.id,
      name: child.name,
      kind: child.kind,
      desired: 'present',
      observed: 'unknown',
      undo: child.undo,
    },
    input.destination,
  )
  return {
    id: written.id,
    kind: child.kind,
    name: child.name,
    observed: 'unknown',
    undo: written.undo,
  }
}
