import { expect, test } from 'bun:test'
import { environmentNameConflictRefusal, setupWorkerRunUserOnlyRefusal } from './setup-refusals.ts'

test('the worker-run refusal names the user, and the conflict remedy names the line to delete', () => {
  const worker = setupWorkerRunUserOnlyRefusal('migration', 'machine setup apply')
  expect(worker.message).toContain('cleared by: ask the user to run machine setup apply')
  const where = { name: 'OLD', path: '/p/.env', line: 3 }
  const conflict = environmentNameConflictRefusal(where, { ...where, name: 'NEW', line: 4 }, 'X')
  expect(conflict.message).toContain('cleared by: delete /p/.env line 4')
})
