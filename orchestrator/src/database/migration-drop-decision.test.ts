import { expect, test } from 'bun:test'
import { validatedMigrationJournalEntries } from './migration-compatibility.ts'
import { decideMigrationDrop } from './migration-drop-decision.ts'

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
