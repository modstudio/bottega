import { expect, test } from 'bun:test'
import { unknownChangeTreeChildren } from './change-child-orphan-report.ts'

test('unknown child resources are reported by kind without becoming deletion instructions', () => {
  const known = '01a2804144217695a32d19939cef0d68'
  const unknown = '01a2804144217695a32d19939cef0d69'
  expect(
    unknownChangeTreeChildren(new Set([known]), {
      compose: [`t_${known}`, `t_${unknown}`],
      database: [`t_${unknown}_app`],
      ports: [
        { allocationKey: 'ports:21000', label: known },
        { allocationKey: 'ports:21010', label: unknown },
      ],
    }),
  ).toEqual([
    { kind: 'compose', name: `t_${unknown}`, treeToken: unknown },
    { kind: 'database', name: `t_${unknown}_app`, treeToken: unknown },
    { kind: 'ports', name: 'ports:21010', treeToken: unknown },
  ])
})
