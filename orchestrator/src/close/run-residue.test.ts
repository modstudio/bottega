import { describe, expect, test } from 'bun:test'
import { residueOutsideRoots } from './run-residue.ts'

const roots = {
  tree: '/trees/run',
  scratch: '/state/runs/run/scratch',
  runtimeDir: '/state/runs/sandbox-root',
  stateDirectory: '/state',
}

describe('run residue outside owned roots', () => {
  test('records a reported absolute path that remains after teardown', () => {
    expect(residueOutsideRoots(['/tmp/store.db'], () => true, roots)).toEqual([
      { path: '/tmp/store.db', reason: 'present after teardown' },
    ])
  })

  test('does not record an absent path', () => {
    expect(residueOutsideRoots(['/tmp/gone'], () => false, roots)).toEqual([])
  })

  test.each([
    '/trees/run/file',
    '/state/runs/run/scratch/file',
    '/state/runs/sandbox-root/file',
    '/state/other/file',
  ])('does not stat or record a path inside an owned root: %s', (path) => {
    expect(
      residueOutsideRoots(
        [path],
        () => {
          throw new Error('inside paths must not be inspected')
        },
        roots,
      ),
    ).toEqual([])
  })

  test('ignores relative reported paths', () => {
    expect(residueOutsideRoots(['relative.txt'], () => true, roots)).toEqual([])
  })

  test('records a non-not-found stat failure', () => {
    expect(
      residueOutsideRoots(
        ['/tmp/unreadable'],
        () => {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        },
        roots,
      ),
    ).toEqual([{ path: '/tmp/unreadable', reason: 'not removable: permission denied' }])
  })

  test('treats a not-found stat race as absent', () => {
    expect(
      residueOutsideRoots(
        ['/tmp/raced'],
        () => {
          throw Object.assign(new Error('not found'), { code: 'ENOENT' })
        },
        roots,
      ),
    ).toEqual([])
  })
})
