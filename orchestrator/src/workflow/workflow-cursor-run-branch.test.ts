import { expect, test } from 'bun:test'
import { readCursorImplementRunBranch } from './workflow-cursor-run-branch.ts'
import { CURSOR_RECORD_ID, database, insertRun } from './workflow-floor-evidence.fixture.ts'

test('reads the newest implement run bound to the cursor, and null when none carries a branch', () => {
  const d = database()
  expect(readCursorImplementRunBranch(CURSOR_RECORD_ID, d)).toBeNull()
  const bind = (id: string) =>
    d.query('UPDATE run SET cursor_record_id=? WHERE record_id=?').run(CURSOR_RECORD_ID, id)
  bind(insertRun(d, { project: 'fixture', branch: null, startedAt: '2026-09-03' }))
  expect(readCursorImplementRunBranch(CURSOR_RECORD_ID, d)).toBeNull()
  bind(insertRun(d, { project: 'fixture', branch: 'DEV-1-old', startedAt: '2026-09-01' }))
  bind(insertRun(d, { project: 'fixture', branch: 'DEV-1-new', startedAt: '2026-09-02' }))
  insertRun(d, { project: 'fixture', branch: 'DEV-1-unbound', startedAt: '2026-09-04' })
  expect(readCursorImplementRunBranch(CURSOR_RECORD_ID, d)).toBe('DEV-1-new')
})
