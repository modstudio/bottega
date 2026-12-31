import { expect, test } from 'bun:test'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { recordedChangeReleaseDecision } from '../cleanup/cleanup-sweep-orphan-archive.ts'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import { changeLabel } from './change-label.ts'
import { leasedChangeTreeReleaseResult } from './leased-change-tree-release-result.ts'
import { lifecycleLeaseHeldRefusal } from './lifecycle-lease-refusal.ts'
import { formatReconcilePass } from './reconciler.ts'
import { treeIdentity } from './tree-identity.ts'

const id = '01990000-0000-7000-8000-000000003146'
const flow = { id, taskKey: null, number: 7, epoch: 3, leaseUntil: null } as LifecycleChangeRecord

function thrown(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('expected a refusal')
}

const leased = leasedChangeTreeReleaseResult(flow)
const stopped = recordedChangeReleaseDecision(id, {
  matched: true,
  result: {
    ...leased,
    reports: [{ changeId: id, changeKey: changeLabel(flow, true), kind: 'stop' }],
  },
})

test.each([
  ['label', changeLabel(flow)],
  ['bare label', changeLabel(flow, true)],
  ['tree identity', thrown(() => treeIdentity(flow, { path: '/repo' }))],
  ['leased release', formatReconcilePass(leased)[0]!],
  ['orphan release', 'detail' in stopped ? stopped.detail : ''],
  [
    'held lease',
    lifecycleLeaseHeldRefusal(null, new LifecycleLeaseHeldError('other', 'later'), 7).message,
  ],
])('a %s message calls a flow without a task by its number', (_message, text) => {
  expect(text).toStartWith('flow 7')
  expect(text).not.toContain(`change ${id}`)
})
