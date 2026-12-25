import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { orphanChangeLockDecision } from './orphan-change-lock-decision.ts'

const changeId = '01a2804b-1890-7022-84ff-6935c9cd8420'
const ownReason = `${PLATFORM_SLUG} ${changeId} e1`
const ownLock = {
  locked: true,
  lockReason: ownReason,
  folderName: `orch-${changeId}`,
}

test('an own lock asks for one lifecycle change lookup', () => {
  expect(orphanChangeLockDecision({ ...ownLock, lookup: { outcome: 'not-read' } })).toEqual({
    action: 'lookup',
    changeId,
  })
})

test('a recorded own lock hands the tree to change release', () => {
  expect(orphanChangeLockDecision({ ...ownLock, lookup: { outcome: 'recorded' } })).toEqual({
    action: 'release',
    changeId,
  })
})

test('an absent own lock permits exactly the observed reason', () => {
  expect(orphanChangeLockDecision({ ...ownLock, lookup: { outcome: 'absent' } })).toEqual({
    action: 'archive',
    permittedLockReason: ownReason,
  })
})

test('a failed own-lock lookup keeps the tree as a failed observation', () => {
  expect(
    orphanChangeLockDecision({
      ...ownLock,
      lookup: { outcome: 'failed', detail: 'record unavailable' },
    }),
  ).toMatchObject({ action: 'keep', owner: 'failed observation', failed: true })
})

test.each([
  ['a foreign reason', 'person is working', `orch-${changeId}`],
  ['no reason', null, `orch-${changeId}`],
  ['an own-format reason for another folder', ownReason, 'orch-another-change'],
] as const)('%s keeps the lock without a lookup', (_label, lockReason, folderName) => {
  expect(
    orphanChangeLockDecision({
      locked: true,
      lockReason,
      folderName,
      lookup: { outcome: 'not-read' },
    }),
  ).toMatchObject({ action: 'keep', owner: 'foreign lock', failed: false })
})

test.each([
  ['lock state', false, ownReason],
  ['lock reason', true, `${PLATFORM_SLUG} ${changeId} e2`],
] as const)('a changed %s after lookup is a failed observation', (_label, locked, lockReason) => {
  expect(
    orphanChangeLockDecision({
      ...ownLock,
      locked,
      lockReason,
      lookup: { outcome: 'recorded' },
      expectedLock: { locked: true, lockReason: ownReason },
    }),
  ).toMatchObject({ action: 'keep', owner: 'failed observation', failed: true })
})
