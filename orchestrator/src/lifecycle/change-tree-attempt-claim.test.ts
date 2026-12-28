import { expect, test } from 'bun:test'
import type {
  LifecycleClaimRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { acquireRunLease } from '../run/run-lease.ts'
import { claimChangeTreeAttempt } from './change-tree-attempt-claim.ts'
import { ProvisionClaimTaken } from './change-tree-write-fence.ts'
import type { LifecycleService } from './lifecycle-service.ts'

const tree = {
  id: 'tree',
  changeId: 'change',
  kind: 'tree',
  machine: 'machine',
} as LifecycleResourceRecord
const destination = { destinationSpaceId: 'space' }

test.each([false, true])(
  'the change-tree attempt entry refuses another live attempt claim (fresh=%s)',
  async (fresh) => {
    const liveRunId = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const lease = acquireRunLease(liveRunId)
    let created = false
    let taken = false
    try {
      const claim = {
        id: 'claim',
        resourceId: tree.id,
        holderKind: 'attempt',
        holderId: liveRunId,
        machine: 'machine',
        liveUntil: null,
        createdAt: '2026-12-16T00:00:00.000Z',
        clearedAt: null,
      } satisfies LifecycleClaimRecord
      const service = {
        resources: async () => [tree],
        claims: async () => [claim],
        takeClaim: async () => {
          taken = true
        },
      } as unknown as LifecycleService
      const result = claimChangeTreeAttempt({
        service,
        changeId: 'change',
        holderId: 'new-run',
        fresh,
        machine: 'machine',
        destination,
        createTree: async () => {
          created = true
          return tree
        },
      })
      await expect(result).rejects.toThrow(`change tree has live attempt claim ${liveRunId}`)
      if (fresh) await expect(result).rejects.toBeInstanceOf(ProvisionClaimTaken)
      expect(created).toBeFalse()
      expect(taken).toBeFalse()
    } finally {
      lease.release()
    }
  },
)

test('the change-tree attempt entry creates and takes this run claim once', async () => {
  const claims: unknown[] = []
  const service = {
    resources: async () => [],
    claims: async () => [],
    takeClaim: async (...args: unknown[]) => {
      claims.push(args)
    },
  } as unknown as LifecycleService
  await expect(
    claimChangeTreeAttempt({
      service,
      changeId: 'change',
      holderId: 'run',
      fresh: false,
      machine: 'machine',
      destination,
      createTree: async () => tree,
    }),
  ).resolves.toBe(tree)
  expect(claims).toHaveLength(1)
  expect(claims[0]).toEqual([
    tree.id,
    { holderKind: 'attempt', holderId: 'run', machine: 'machine' },
    destination,
  ])
})
