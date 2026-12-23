import { expect, test } from 'bun:test'
import {
  docOwnerActiveSpaceFindings,
  docOwnerActiveSpaceSourceViolations,
  docOwnerActiveSpaceViolations,
} from './check-doc-owner-active-space.ts'

const violations = (files: Record<string, string>) =>
  docOwnerActiveSpaceViolations(docOwnerActiveSpaceFindings(files))

test('production source has no doc owner decision that reads the active space', () => {
  expect(docOwnerActiveSpaceSourceViolations()).toEqual([])
})

test('refuses an owner decision that reads the active space', () => {
  expect(
    violations({
      'orchestrator/src/record/own.ts':
        'export function recordCacheAddressOwner(input: { activeSpaceId: string }) { return input.activeSpaceId }',
    }),
  ).toHaveLength(2)
})

test('refuses a caller that passes the active space into an owner decision', () => {
  expect(
    violations({
      'orchestrator/src/record/feed.ts':
        'function pull(identity: { activeSpaceId: string }) { return applyPage({ activeSpaceId: identity.activeSpaceId }) }',
    }),
  ).toHaveLength(2)
  expect(
    violations({
      'orchestrator/src/doc/read.ts':
        'const read = () => { const space = activeRecordSpace(db()); return localDocOwnerSpace(db(), space) }',
    }),
  ).toHaveLength(1)
})

test('refuses the fact type of an owner decision that names the active space', () => {
  expect(
    violations({ 'orchestrator/src/record/feed.ts': 'type Ownership = { activeSpaceId: string }' }),
  ).toHaveLength(1)
})

test('allows other uses of the active space and typed parameters of a caller', () => {
  expect(
    violations({
      'orchestrator/src/record/other.ts':
        'function pullSubjects(identity: { activeSpaceId: string }) { return identity.activeSpaceId }',
      'orchestrator/src/record/feed.ts':
        'function pullPages(input: { identity: { activeSpaceId: string } }) { return applyPage(input.identity.personalSpaceId) }',
      'orchestrator/src/record/feed.test.ts':
        'function recordCacheAddressOwner() { return activeSpaceId }',
    }),
  ).toEqual([])
})
