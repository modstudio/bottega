import { expect, test } from 'bun:test'
import { backupCoverage, backupStoreNames } from './setup-env-backup-coverage.ts'

const oldRecordUrl = ['ORCH', 'RECORD', 'URL'].join('_')
const oldRecordPassword = ['ORCH', 'RECORD', 'PASSWORD'].join('_')

test('covers assignments and non-assignment lines retained by the live file', () => {
  expect(
    backupCoverage({
      backup: `# retained\n${oldRecordUrl}=value\n\n`,
      live: '# retained\nBOTTEGA_RECORD_URL=value\n',
      sealed: {},
    }),
  ).toEqual({ kind: 'covered' })
  expect(backupStoreNames(`${oldRecordUrl}=value\n`, 'BOTTEGA_RECORD_URL=value\n')).toEqual([])
})

test('covers an assignment by the sealed store only', () => {
  const backup = `${oldRecordPassword}="stored value"\n`
  expect(backupStoreNames(backup, '')).toEqual(['BOTTEGA_RECORD_PASSWORD', oldRecordPassword])
  expect(
    backupCoverage({ backup, live: '', sealed: { BOTTEGA_RECORD_PASSWORD: 'stored value' } }),
  ).toEqual({ kind: 'covered' })
})

test('covers an assignment by the live file only without requiring sealed values', () => {
  expect(
    backupCoverage({
      backup: 'PATH=/opt/bin\n',
      live: 'PATH=/opt/bin\n',
      sealed: null,
    }),
  ).toEqual({ kind: 'covered' })
})

test('names an uncovered assignment without returning its value', () => {
  const result = backupCoverage({
    backup: 'PRIVATE_KEY=planted-fixture-value\n',
    live: '',
    sealed: {},
  })
  expect(result).toEqual({
    kind: 'uncovered',
    names: ['PRIVATE_KEY'],
    differingLines: 0,
    storeUnread: false,
  })
})

test('keeps an assignment when the sealed store is unreadable', () => {
  expect(backupCoverage({ backup: 'PRIVATE_KEY=v\n', live: '', sealed: null })).toEqual({
    kind: 'uncovered',
    names: ['PRIVATE_KEY'],
    differingLines: 0,
    storeUnread: true,
  })
})

test('counts a differing non-assignment line', () => {
  expect(backupCoverage({ backup: 'alias old="tool --old"\n', live: '', sealed: {} })).toEqual({
    kind: 'uncovered',
    names: [],
    differingLines: 1,
    storeUnread: false,
  })
})

test('keeps a value mismatch under the replacement name', () => {
  expect(
    backupCoverage({
      backup: `${oldRecordUrl}=original\n`,
      live: 'BOTTEGA_RECORD_URL=different\n',
      sealed: {},
    }),
  ).toEqual({
    kind: 'uncovered',
    names: [oldRecordUrl],
    differingLines: 0,
    storeUnread: false,
  })
})

test('keeps a sealed value mismatch', () => {
  expect(
    backupCoverage({
      backup: `${oldRecordPassword}=original\n`,
      live: '',
      sealed: { BOTTEGA_RECORD_PASSWORD: 'different' },
    }),
  ).toEqual({
    kind: 'uncovered',
    names: [oldRecordPassword],
    differingLines: 0,
    storeUnread: false,
  })
})
