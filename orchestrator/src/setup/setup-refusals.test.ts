import { expect, test } from 'bun:test'
import {
  environmentNameConflictRefusal,
  environmentNameResidueRefusal,
  environmentProcessConflictRefusal,
  legacyPathNotRemovableRefusal,
  legacyPathRetargetedRefusal,
  recipeExistsRefusal,
  recipeParentOutsideRepositoryRefusal,
  recipePathNotDirectoryRefusal,
  recipePathOutsideRepositoryRefusal,
  recipePathSymlinkRefusal,
  restoreManifestMalformedRefusal,
  restoreStateFileAbsentRefusal,
  setupWorkerRunUserOnlyRefusal,
} from './setup-refusals.ts'

test('each setup refusal has its own code and one remedy that clears its condition', () => {
  const where = { name: 'OLD', path: '/p/.env', line: 3 }
  const errors = [
    recipePathOutsideRepositoryRefusal('/r'),
    recipeParentOutsideRepositoryRefusal('/r'),
    recipePathSymlinkRefusal('/r/a'),
    recipePathNotDirectoryRefusal('/r/a'),
    recipeExistsRefusal('/r/a'),
    legacyPathNotRemovableRefusal('/bin/x'),
    legacyPathRetargetedRefusal('/bin/x', '/y'),
    restoreStateFileAbsentRefusal('/s.db'),
    restoreManifestMalformedRefusal('/b'),
    environmentNameConflictRefusal(where, { ...where, name: 'NEW', line: 4 }, 'NEWER'),
    environmentNameResidueRefusal('OLD', '/p/.env', 3),
    environmentProcessConflictRefusal('A and B'),
    setupWorkerRunUserOnlyRefusal('restore', 'machine setup restore'),
  ]
  const codes = errors.map((error) => error.refusalDetail.code)
  expect(new Set(codes).size).toBe(errors.length)
  for (const error of errors) {
    expect(codes.every((code) => code.startsWith('setup.'))).toBe(true)
    expect(error.refusalDetail.remedies).toHaveLength(1)
  }
})

test('the worker-run refusal names the user, and the conflict remedy names the line to delete', () => {
  const worker = setupWorkerRunUserOnlyRefusal('migration', 'machine setup apply')
  expect(worker.message).toContain('cleared by: ask the user to run machine setup apply')
  const where = { name: 'OLD', path: '/p/.env', line: 3 }
  const conflict = environmentNameConflictRefusal(where, { ...where, name: 'NEW', line: 4 }, 'X')
  expect(conflict.message).toContain('cleared by: delete /p/.env line 4')
})
