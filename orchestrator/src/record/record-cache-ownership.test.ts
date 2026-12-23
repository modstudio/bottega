import { expect, test } from 'bun:test'
import { recordWriteSpace } from '../../../shared/record-write-space.ts'
import { docWriteProjectName } from '../doc/doc-write-allowed.ts'
import {
  recordCacheAddressOwner,
  recordCacheSpaceOwnsAddress,
  recordCacheSpaceOwnsSubject,
} from './record-cache-ownership.ts'

const projectSpaces = new Map<string, string | null>([
  ['alpha', 'space-alpha'],
  ['outside', null],
])

test('a project address belongs to its destination and every other address to the personal space', () => {
  const address = (scope: string, subject: string | null) =>
    recordCacheAddressOwner({ scope, subject, personalSpaceId: 'space-personal', projectSpaces })
  expect(address('project', 'alpha')).toBe('space-alpha')
  expect(address('settings', 'alpha')).toBe('space-alpha')
  expect(address('global', null)).toBe('space-personal')
  expect(address('canon', null)).toBe('space-personal')
})

test('a registered project with no resolvable space, or no personal space, has no owner', () => {
  expect(
    recordCacheAddressOwner({
      scope: 'canon',
      subject: 'outside',
      personalSpaceId: 'space-personal',
      projectSpaces,
    }),
  ).toBeNull()
  expect(
    recordCacheAddressOwner({
      scope: 'global',
      subject: null,
      personalSpaceId: null,
      projectSpaces,
    }),
  ).toBeNull()
})

test('a project not registered on this machine is owned by the personal space like a project-less doc', () => {
  expect(
    recordCacheAddressOwner({
      scope: 'canon',
      subject: 'unregistered',
      personalSpaceId: 'space-personal',
      projectSpaces,
    }),
  ).toBe('space-personal')
})

test('the cache decision and the hosted write decision agree on every address', () => {
  const facts = {
    declaredSpaces: { alpha: 'space-alpha', outside: null },
    personalSpaceId: 'space-personal',
    memberships: [{ spaceId: 'space-alpha', slug: 'space-alpha', permission: 'write' }],
  }
  for (const [scope, subject] of [
    ['project', 'alpha'],
    ['canon', 'alpha'],
    ['canon', 'outside'],
    ['global', null],
    ['settings', null],
  ] as const) {
    const project = docWriteProjectName(scope, subject)
    const written = recordWriteSpace(
      project ? { kind: 'project', name: project } : { kind: 'personal' },
      facts,
    )
    expect(
      recordCacheAddressOwner({ scope, subject, personalSpaceId: 'space-personal', projectSpaces }),
    ).toBe('spaceId' in written ? written.spaceId : null)
  }
})

test('a pulling space may apply only documents whose address it owns', () => {
  const base = { personalSpaceId: 'space-personal', projectSpaces }
  expect(
    recordCacheSpaceOwnsAddress({
      scope: 'canon',
      subject: 'alpha',
      pullingSpaceId: 'space-alpha',
      ...base,
    }),
  ).toBe(true)
  expect(
    recordCacheSpaceOwnsAddress({
      scope: 'global',
      subject: null,
      pullingSpaceId: 'space-alpha',
      ...base,
    }),
  ).toBe(false)
  expect(
    recordCacheSpaceOwnsAddress({
      scope: 'global',
      subject: null,
      pullingSpaceId: 'space-personal',
      ...base,
    }),
  ).toBe(true)
  expect(
    recordCacheSpaceOwnsAddress({
      scope: 'project',
      subject: 'outside',
      pullingSpaceId: 'space-personal',
      ...base,
    }),
  ).toBe(false)
})

test('a pulling space may apply only subjects whose project it owns', () => {
  expect(recordCacheSpaceOwnsSubject('alpha', 'space-alpha', projectSpaces)).toBe(true)
  expect(recordCacheSpaceOwnsSubject('alpha', 'space-active', projectSpaces)).toBe(false)
  expect(recordCacheSpaceOwnsSubject('outside', 'space-active', projectSpaces)).toBe(false)
})
