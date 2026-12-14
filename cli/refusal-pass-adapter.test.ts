import { Database } from 'bun:sqlite'
import { afterEach, beforeAll, expect, test } from 'bun:test'
import { DB_PATH } from '../orchestrator/src/database/db.ts'
import { applyMigrations } from '../orchestrator/src/database/migrations.ts'
import { installOverrideRequest } from '../orchestrator/src/refusal-override/refusal-override-pass.ts'
import { registerStandardRuntime } from '../orchestrator/src/runtime/runtime-registration.ts'
import { installResolvedOverrideRequest } from '../orchestrator/test/override-install.ts'
import { setMachineValue } from '../shared/machine-config.ts'
import { cliRefusalPass } from './refusal-pass-adapter.ts'

const subject = { kind: 'task', id: 'DEV-1' }

beforeAll(() => {
  setMachineValue('machine.id', '01990000-0000-7000-8000-0000000000aa')
  registerStandardRuntime()
  const database = new Database(DB_PATH, { create: true })
  try {
    database.exec('PRAGMA foreign_keys = ON;')
    applyMigrations(database)
  } finally {
    database.close()
  }
})

afterEach(() => installOverrideRequest(null))

test('an installed request passes its own passable code once through the adapter', () => {
  installResolvedOverrideRequest({
    code: 'pull-request.triage-incomplete',
    reason: 'probe',
    type: 'bypass',
    rulingId: null,
  })
  expect(cliRefusalPass.pass('pull-request.triage-incomplete', subject)).toBe(true)
  expect(cliRefusalPass.remedy('pull-request.triage-incomplete').text).toContain(
    '--override pull-request.triage-incomplete',
  )
})

test('a code that is not passable never passes and its remedy says so', () => {
  installResolvedOverrideRequest({
    code: 'pull-request.triage-incomplete',
    reason: 'probe',
    type: 'bypass',
    rulingId: null,
  })
  expect(cliRefusalPass.pass('not.a.code', subject)).toBe(false)
  expect(cliRefusalPass.remedy('not.a.code').text).toContain('not a refusal an override can pass')
})
