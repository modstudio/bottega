import { expect, test } from 'bun:test'
import { releaseMigrationSetDecision } from './release-migration-set-decision.ts'

test('only the migration set proved readable by the installed migrator is applied', () => {
  expect(releaseMigrationSetDecision({ installedHash: 'same', candidateHash: 'same' })).toEqual({
    action: 'apply',
  })
  expect(
    releaseMigrationSetDecision({ installedHash: 'installed', candidateHash: 'candidate' }),
  ).toEqual({ action: 'refuse' })
})
