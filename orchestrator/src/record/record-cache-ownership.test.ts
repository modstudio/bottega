import { expect, test } from 'bun:test'
import {
  recordCacheAddressOwner,
  recordCacheProjectOwner,
  recordCacheSpaceOwnsAddress,
  recordCacheSpaceOwnsSubject,
} from './record-cache-ownership.ts'

const projectSpaces = new Map<string, string | null>([
  ['alpha', 'space-alpha'],
  ['fallback', 'space-active'],
  ['outside', null],
])

test('a project uses its mapped destination or falls back to the active space', () => {
  expect(recordCacheProjectOwner('alpha', 'space-active', projectSpaces)).toBe('space-alpha')
  expect(recordCacheProjectOwner('outside', 'space-active', projectSpaces)).toBeNull()
  expect(recordCacheProjectOwner('unmapped', 'space-active', projectSpaces)).toBe('space-active')
})

test('project addresses use their destination while other addresses use the active space', () => {
  expect(
    recordCacheAddressOwner({
      scope: 'project',
      subject: 'alpha',
      activeSpaceId: 'space-active',
      projectSpaces,
    }),
  ).toBe('space-alpha')
  expect(
    recordCacheAddressOwner({
      scope: 'settings',
      subject: 'fallback',
      activeSpaceId: 'space-active',
      projectSpaces,
    }),
  ).toBe('space-active')
  expect(
    recordCacheAddressOwner({
      scope: 'global',
      subject: null,
      activeSpaceId: 'space-active',
      personalSpaceId: 'space-personal',
      projectSpaces,
    }),
  ).toBe('space-personal')
  expect(
    recordCacheAddressOwner({
      scope: 'canon',
      subject: 'outside',
      activeSpaceId: 'space-active',
      projectSpaces,
    }),
  ).toBeNull()
})

test('project-less addresses fall back to the active space without a personal space', () => {
  expect(
    recordCacheAddressOwner({
      scope: 'global',
      subject: null,
      activeSpaceId: 'space-active',
      personalSpaceId: null,
      projectSpaces,
    }),
  ).toBe('space-active')
})

test('a pulling space may apply only documents whose address it owns', () => {
  expect(
    recordCacheSpaceOwnsAddress({
      scope: 'canon',
      subject: 'alpha',
      pullingSpaceId: 'space-alpha',
      activeSpaceId: 'space-active',
      personalSpaceId: 'space-personal',
      projectSpaces,
    }),
  ).toBe(true)
  expect(
    recordCacheSpaceOwnsAddress({
      scope: 'global',
      subject: null,
      pullingSpaceId: 'space-alpha',
      activeSpaceId: 'space-active',
      projectSpaces,
    }),
  ).toBe(false)
  expect(
    recordCacheSpaceOwnsAddress({
      scope: 'global',
      subject: null,
      pullingSpaceId: 'space-personal',
      activeSpaceId: 'space-active',
      personalSpaceId: 'space-personal',
      projectSpaces,
    }),
  ).toBe(true)
  expect(
    recordCacheSpaceOwnsAddress({
      scope: 'project',
      subject: 'outside',
      pullingSpaceId: 'space-active',
      activeSpaceId: 'space-active',
      projectSpaces,
    }),
  ).toBe(false)
})

test('a pulling space may apply only subjects whose project it owns', () => {
  expect(recordCacheSpaceOwnsSubject('alpha', 'space-alpha', projectSpaces)).toBe(true)
  expect(recordCacheSpaceOwnsSubject('alpha', 'space-active', projectSpaces)).toBe(false)
  expect(recordCacheSpaceOwnsSubject('outside', 'space-active', projectSpaces)).toBe(false)
})
