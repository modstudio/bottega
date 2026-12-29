import { expect, test } from 'bun:test'
import { validatedMigrationJournalEntries } from './migration-compatibility.ts'
import {
  decideMigrationDrop,
  decideOutstandingDrops,
  entryDropsMayApply,
  migrationDropKey,
} from './migration-drop-decision.ts'

const live = {
  target: 'jobs.payload',
  live: 'SELECT count(*) FROM jobs',
  clearedBy: { kind: 'command' as const, argv: ['drain-jobs'] },
}
const rebuilt = { target: 'jobs', rebuilt: true as const }
const journal = (drops: unknown) =>
  validatedMigrationJournalEntries([{ idx: 0, when: 1, tag: 'fixture', drops }])

test('the journal accepts live drop remedies and table rebuilds', () => {
  const edit = {
    ...live,
    target: 'archive',
    clearedBy: { kind: 'edit' as const, text: 'Drain archive' },
  }
  expect(journal([live, rebuilt, edit])[0]?.drops).toEqual([live, rebuilt, edit])
  expect(journal(undefined)[0]?.drops).toBeUndefined()
  expect(() => validatedMigrationJournalEntries(undefined)).toThrow('no entries array')
})

test.each(
  [
    null,
    [{}],
    [{ ...live, live: '' }],
    [{ ...live, clearedBy: { kind: 'command', argv: [] } }],
    [{ ...live, clearedBy: { kind: 'edit' as const, text: '' } }],
    [{ ...rebuilt, target: 'jobs.payload' }],
    [{ ...rebuilt, live: live.live }],
    [live, { ...live, target: 'JOBS.PAYLOAD' }],
  ].map((drops) => [drops] as const),
)('rejects invalid drop declarations %#', (drops) => {
  expect(() => journal(drops)).toThrow('invalid migration drops')
})

test('classifies clear, blocked, undecided and rebuilt targets', () => {
  expect([0, 2, null].map((count) => decideMigrationDrop('fixture', live, count).state)).toEqual([
    'clear',
    'blocked',
    'undecided',
  ])
  expect(decideMigrationDrop('fixture', rebuilt, null)).toMatchObject({ state: 'clear', count: 0 })
})

test('one pass covers the exact blocked set, and never an undecided or later-found drop', () => {
  const blocked = decideMigrationDrop('a', live, 2)
  const later = decideMigrationDrop('b', { ...live, target: 'archive' }, 1)
  const undecided = decideMigrationDrop('a', { ...live, target: 'other' }, null)
  const none = new Set<string>()
  const covered = new Set([migrationDropKey(blocked)])

  expect(decideOutstandingDrops([blocked], [later], none).passable).toEqual([blocked, later])
  expect(decideOutstandingDrops([blocked, undecided], [], none)).toEqual({
    outstanding: [blocked, undecided],
    passable: null,
  })
  expect(decideOutstandingDrops([later], [], covered)).toEqual({
    outstanding: [later],
    passable: null,
  })
  expect(entryDropsMayApply([blocked], covered)).toBe(true)
  expect(entryDropsMayApply([blocked], none)).toBe(false)
  expect(entryDropsMayApply([undecided], covered)).toBe(false)
})
