import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  canonHydrateEmptyProjectStoreRefusal,
  canonImportEmptySetRefusal,
  canonMirrorBranchUnownedRefusal,
  userCanonHydrateWorkerRunRefusal,
} from './canon-refusals.ts'

test('the worker-run refusal names the user and the empty-store refusal renders both remedies', () => {
  expect(userCanonHydrateWorkerRunRefusal().message).toContain(
    `cleared by: ask the user to run ${PLATFORM_SLUG} doc canon hydrate --user`,
  )
  const empty = canonHydrateEmptyProjectStoreRefusal().message
  expect(empty).toContain(`${PLATFORM_SLUG} doc canon import --project`)
  expect(empty).toContain('cleared by: or remove the managed canon files yourself')
})

test('one empty-set code serves project and user import, each with its own remedy', () => {
  const project = canonImportEmptySetRefusal('project').refusalDetail
  const user = canonImportEmptySetRefusal('user').refusalDetail
  expect(project.code).toBe(user.code)
  expect(user.condition).toContain('user canon import')
  expect(project.remedies).not.toEqual(user.remedies)
})

test('the unowned branch refusal states the expected tip and base', () => {
  expect(canonMirrorBranchUnownedRefusal('b', 'abc', 'old', 'base').message).toContain(
    'expected prior canon-mirror tip old or base base',
  )
})
