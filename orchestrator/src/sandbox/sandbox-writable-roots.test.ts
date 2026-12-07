import { expect, test } from 'bun:test'
import { missingWritableRoots } from './sandbox-writable-roots.ts'

test('missing writable roots reports only grants absent at launch time', () => {
  expect(
    missingWritableRoots(
      ['/run/tree', '/run/scratch', '/run/harness'],
      (path) => path !== '/run/harness',
    ),
  ).toEqual(['/run/harness'])
  expect(missingWritableRoots(['/run/tree'], () => true)).toEqual([])
})
