import { describe, expect, test } from 'bun:test'
import { decideDocOwnerRepair, type RepairDoc } from './record-doc-owner-repair-decision.ts'

const source: RepairDoc = {
  id: 'source',
  scope: 'settings',
  subject: null,
  owner: null,
  slug: 'machine',
  title: 'Title',
  body: 'Body',
  delivery: 'demand',
  audiences: ['technical'],
  parentId: null,
  position: 2,
  featured: false,
  status: 'current',
  kind: 'working',
  form: null,
  articleSubjectId: null,
  relatedSubjectIds: [],
  sourceFiles: [],
  checkedAgainstCommit: null,
  summary: null,
  replacementSlug: null,
  latestRevisionId: 'revision',
  deletedAt: null,
}

const decide = (overrides: Partial<Parameters<typeof decideDocOwnerRepair>[0]> = {}) =>
  decideDocOwnerRepair({
    source,
    liveChildren: 0,
    destination: null,
    canWriteSource: true,
    canWriteDestination: true,
    ...overrides,
  })

describe('document owner repair decision', () => {
  test('creates a missing copy and deletes an identical existing copy', () => {
    expect(decide()).toEqual({ action: 'create-then-delete' })
    expect(decide({ destination: { ...source, id: 'destination' } })).toEqual({
      action: 'delete-existing-copy',
    })
  })

  test('refuses unsafe source shapes and missing permissions', () => {
    expect(decide({ source: { ...source, parentId: 'parent' } })).toMatchObject({
      action: 'refuse',
      reason: 'source has a parent',
    })
    expect(decide({ liveChildren: 1 })).toMatchObject({
      action: 'refuse',
      reason: 'source has live children',
    })
    expect(decide({ source: { ...source, relatedSubjectIds: ['subject'] } })).toMatchObject({
      action: 'refuse',
      reason: 'source has related subjects',
    })
    expect(decide({ canWriteSource: false })).toMatchObject({
      action: 'refuse',
      reason: 'missing write permission for the source space',
    })
    expect(decide({ canWriteDestination: false })).toMatchObject({
      action: 'refuse',
      reason: 'missing write permission for the personal space',
    })
  })

  test('refuses a different personal-space row by address', () => {
    expect(decide({ destination: { ...source, id: 'destination', body: 'Different' } })).toEqual({
      action: 'refuse',
      reason: 'already exists in the personal space with different content',
    })
    expect(decide({ destination: { ...source, id: 'destination', title: 'Different' } })).toEqual({
      action: 'refuse',
      reason: 'already exists in the personal space with different content',
    })
    expect(
      decide({ destination: { ...source, id: 'destination', audiences: ['operations'] } }),
    ).toEqual({
      action: 'refuse',
      reason: 'already exists in the personal space with different content',
    })
  })
})
