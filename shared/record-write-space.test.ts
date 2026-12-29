import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import {
  checkRequestedRecordSpaceOwner,
  commandProjectsInSpace,
  type RecordWriteOwner,
  recordWriteSpace,
  requestedRecordWriteSpace,
} from './record-write-space.ts'

const memberships = [{ spaceId: 'project-id', slug: 'project-space', permission: 'write' }]
const facts = {
  declaredSpaces: { fixture: 'project-space' },
  personalSpaceId: 'personal-id',
  memberships,
}

describe('recordWriteSpace', () => {
  for (const [owner, spaceId] of [
    [{ kind: 'project', name: 'fixture' }, 'project-id'],
    [{ kind: 'task', projectName: 'fixture' }, 'project-id'],
    [{ kind: 'session', checkoutProject: 'fixture' }, 'project-id'],
    [{ kind: 'session', checkoutProject: null }, 'personal-id'],
    [{ kind: 'personal' }, 'personal-id'],
    [{ kind: 'space', value: 'explicit-id' }, 'explicit-id'],
  ] as const) {
    test(`routes ${owner.kind}`, () => expect(recordWriteSpace(owner, facts)).toEqual({ spaceId }))
  }

  test.each([
    [null, 'no-owner'],
    [{ kind: 'project', name: 'missing' }, 'undeclared-project'],
    [{ kind: 'project', name: 'outside' }, 'declared-space-not-member'],
    [{ kind: 'personal' }, 'personal-space-not-provisioned'],
    [{ kind: 'space', value: null }, 'space-owner-without-value'],
  ] as const)('refuses %p', (owner, refused) => {
    const selectedFacts =
      refused === 'declared-space-not-member'
        ? { ...facts, declaredSpaces: { outside: 'outside-space' } }
        : refused === 'personal-space-not-provisioned'
          ? { ...facts, personalSpaceId: null }
          : facts
    expect(recordWriteSpace(owner as RecordWriteOwner | null, selectedFacts)).toMatchObject({
      refused,
    })
  })

  test('a missing personal space names the sign-in remedy', () => {
    expect(recordWriteSpace({ kind: 'personal' }, { ...facts, personalSpaceId: null })).toEqual({
      refused: 'personal-space-not-provisioned',
      remedy: `run \`${PLATFORM_SLUG} record sign-in\` to restore the personal space`,
    })
  })
})

test('explicit selection checks membership and only compares the typed value to the owner', () => {
  const facts = {
    personalSpaceId: 'personal',
    declaredSpaces: { fixture: 'work' },
    memberships: [
      { spaceId: 'personal', slug: 'personal', permission: 'write' },
      { spaceId: 'work', slug: 'work', permission: 'write' },
    ],
  }
  const project = { kind: 'project', name: 'fixture' } as const
  expect(requestedRecordWriteSpace(null, 'work', facts)).toEqual({
    spaceId: 'work',
    slug: 'work',
  })
  expect(requestedRecordWriteSpace(project, undefined, facts)).toEqual({
    spaceId: 'work',
  })
  expect(requestedRecordWriteSpace(project, 'work', facts)).toEqual({
    spaceId: 'work',
    slug: 'work',
  })
  expect(requestedRecordWriteSpace(project, 'personal', facts)).toHaveProperty(
    'remedy',
    expect.stringContaining('--space work'),
  )
  expect(requestedRecordWriteSpace(null, 'absent', facts)).toHaveProperty(
    'remedy',
    expect.stringContaining('absent'),
  )
  expect(requestedRecordWriteSpace(null, undefined, facts)).toHaveProperty('refused', 'no-owner')
})

test('checks a named owner by slug or id and leaves membership alone without a typed space', async () => {
  const owner = { kind: 'space', value: 'project-space' } as const
  const loadMemberships = async () => [
    ...memberships,
    { spaceId: 'personal-id', slug: 'personal', permission: 'write' },
  ]
  await checkRequestedRecordSpaceOwner(undefined, owner, async () => {
    throw new Error('unexpected membership request')
  })
  await checkRequestedRecordSpaceOwner('project-id', owner, loadMemberships)
  await expect(checkRequestedRecordSpaceOwner('personal', owner, loadMemberships)).rejects.toThrow(
    'the owner belongs to space project-space; retry with --space project-space',
  )
})

test('projects in a space resolve declared slugs and IDs through membership', () => {
  expect(
    commandProjectsInSpace(
      [
        { name: 'slug', space: 'project-space' },
        { name: 'id', space: 'project-id' },
        { name: 'other', space: 'outside' },
        { name: 'undeclared', space: null },
      ],
      memberships,
      'project-id',
    ),
  ).toEqual(new Set(['slug', 'id']))
})
